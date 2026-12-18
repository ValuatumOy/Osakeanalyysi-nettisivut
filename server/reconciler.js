// Fresh-report reconciler (Task D).
//
// A single-flight background loop that walks each pending order through the
// generation state machine and delivers the finished PDF:
//
//   NEW ─(GAP_FILL_ENABLED)→ IMPORTING → RENDERING ─poll→ DELIVERED | FAILED
//
// IMPORTING is the gap fill: wisdom-data-collector imports the company's
// missing report periods into Trunk first (advanceGapFill). It replaced the
// FMP import (FRESH_IMPORT_ENABLED), which is skipped while the gap fill is on.
//
// An order for a company Wisdom did not have (order.newCompany, from the global
// search) takes the same path: the gap fill's request creates the company in
// Trunk from order.isin, with five years of history, in as many rounds as the
// collector needs (it says when positions remain). Such an order waits longer
// (CREATE_MAX_WAIT_MS) and renders only once Wisdom has the company: then its
// ticker becomes Trunk's, which is what the engine looks the company up by.
//
// A "+ Revisions" order also cycles DELIVERED ⇄ REVISING: a customer's
// POST /revisions claims the order and stashes a free-text comment, the
// worker submits it to the report engine's native revision endpoint
// (scope: "estimates" — the engine interprets it and updates the forecast
// itself, no local interpreter here) and polls the resulting job, same
// shape as RENDERING. A ready-report "+ Revisions" order starts life already
// DELIVERED — there is nothing to generate, only to revise later.
//
// A customer's hand edits to the report text take the same DELIVERED ⇄ REVISING
// trip: POST /edits claims the order and stashes `{ pointer: text }`, the
// worker submits it to the engine's edit endpoint (no AI pass, a re-render in
// seconds) and delivers the result as a version of its own, labelled as
// written by the customer rather than the AI. Edits are free and unlimited,
// so they never touch the revision allowance.
//
// It runs inside the always-on Express process (started from index.js). Because
// a fresh FMP import can block up to ~5 minutes and rendering is polled across
// ticks, a run in progress blocks the next tick from re-entering (single-flight).
//
// Delivery publishes to the catalog with no catalog code change: it writes the
// PDF plus a sidecar into REPORT_PDF_DIR, marked hidden + excludeFromFree, so the
// buyer gets it by email now and Phase 2 resale is a later flag-flip. Admin is
// emailed on failure always, and on success (a delivery or a delivered revision)
// when ADMIN_NOTIFY_ON_SUCCESS is set.

const engine = require('./engine-client');
const revisionImages = require('./revision-images');
const email = require('./email');
const fmp = require('./fmp-client');
const collector = require('./collector-client');
const paymentHold = require('./payment-hold');

// Storage backends. In Lambda, CDK sets ORDERS_TABLE / REPORT_PDF_BUCKET →
// DynamoDB orders + S3 catalog. The JSON-file orders module remains only for
// running the Express app locally (the fs module is synchronous; every call
// site awaits, which is a no-op for it and required for the DynamoDB store).
// There is deliberately NO local-disk publish path for delivered PDFs: it
// died with the files.valuatum.com box, and deliver() errors loudly if the
// bucket is not configured rather than writing to a disk nothing serves.
const orders = process.env.ORDERS_TABLE
  ? require('./aws/orders-store')
  : require('./orders');
const pdfStore = process.env.REPORT_PDF_BUCKET
  ? require('./aws/pdf-store')
  : null;

function intEnv(name, fallback) {
  const value = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(value) ? value : fallback;
}

function boolEnv(name, fallback) {
  const value = process.env[name];
  if (value == null || value === '') return fallback;
  return /^(1|true|yes|on)$/i.test(value);
}

function floatEnv(name, fallback) {
  const value = Number.parseFloat(process.env[name] || '');
  return Number.isFinite(value) ? value : fallback;
}

// {"TICKER": fid, ...}: only positive integer fids are kept; a malformed value
// is logged and ignored, so the worker falls back to the engine's own choice.
function fidMapEnv(name) {
  const raw = process.env[name];
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return Object.fromEntries(
      Object.entries(parsed).filter(([, fid]) => Number.isSafeInteger(fid) && fid > 0),
    );
  } catch (err) {
    console.error(`[reconciler] ignoring ${name}: ${err.message}`);
    return {};
  }
}

const INTERVAL_MS = intEnv('RECONCILER_INTERVAL_MS', 45000);
const MAX_POLLS = intEnv('RECONCILER_MAX_POLLS', 40);
const MAX_ATTEMPTS = intEnv('RECONCILER_MAX_ATTEMPTS', 6);
// In-invocation RENDERING poll loop: with a 5-minute sweep cadence
// the worker keeps polling the engine inside one invocation instead of one
// poll per tick. 0 (the default outside Lambda) preserves the old one-poll-per-tick
// behavior; the worker Lambda sets a window that fits its timeout.
const POLL_WINDOW_MS = intEnv('RECONCILER_POLL_WINDOW_MS', 0);
const POLL_DELAY_MS = intEnv('RECONCILER_POLL_DELAY_MS', 20000);
// Emit CloudWatch EMF metrics for failed/stuck orders; Lambda only.
const EMIT_ORDER_METRICS = boolEnv('EMIT_ORDER_METRICS', false);
const STUCK_AFTER_MINUTES = intEnv('ORDER_STUCK_AFTER_MINUTES', 30);
// A new company's order is allowed its creation wait before it counts as stuck.
const CREATE_STUCK_AFTER_MINUTES = intEnv('CREATE_STUCK_AFTER_MINUTES', Math.round(intEnv('CREATE_MAX_WAIT_MS', 3 * 60 * 60 * 1000) / 60000) + 30);
const FRESH_IMPORT_ENABLED = boolEnv('FRESH_IMPORT_ENABLED', false);
// Gap fill before rendering (server/collector-client.js): the collector imports
// the company's missing report periods into Trunk and the render waits for it,
// bounded by GAP_FILL_MAX_WAIT_MS. It replaces the FMP import, so with both
// flags on only the gap fill runs. Whatever its outcome, the order renders:
// a gap fill that cannot finish leaves the report no staler than before, and
// the admin is told.
const GAP_FILL_ENABLED = boolEnv('GAP_FILL_ENABLED', false);
// Under the 30-minute OrdersStuck alarm (NEW/IMPORTING), with room for the render to start.
const GAP_FILL_MAX_WAIT_MS = intEnv('GAP_FILL_MAX_WAIT_MS', 20 * 60 * 1000);
// A new company's creation: the identity resolver may first have to verify its
// ticker and industry (the collector waits for it, §17.18), and five years of
// history arrive in more than one import group, so it gets longer than a gap fill.
const CREATE_MAX_WAIT_MS = intEnv('CREATE_MAX_WAIT_MS', 3 * 60 * 60 * 1000);
// Import groups one order may ask for: the collector caps a group's documents
// and says when positions remain, and the order sends the request again.
const GAP_FILL_MAX_ROUNDS = intEnv('GAP_FILL_MAX_ROUNDS', 4);
// A deferred request (another import of the company is in flight) is sent again after this.
const GAP_FILL_RESEND_MS = intEnv('GAP_FILL_RESEND_MS', 3 * 60 * 1000);
// Trunk saves a delivered import asynchronously (the REST call answers 202);
// after the last group is delivered, the order waits until the model's figures have
// changed (collector.modelFingerprint), at most this long. The whole time passes
// when the import changed nothing or the model cannot be read.
const GAP_FILL_SETTLE_MS = intEnv('GAP_FILL_SETTLE_MS', 5 * 60 * 1000);
// A new company is in Wisdom only once Trunk has fetched its analyst forecasts
// and saved its first model, minutes after the import is delivered: the order
// waits this long for it before it counts as not created.
const CREATE_SAVE_WAIT_MS = intEnv('CREATE_SAVE_WAIT_MS', 20 * 60 * 1000);
const GAP_FILL_POLL_DELAY_MS = intEnv('GAP_FILL_POLL_DELAY_MS', 15 * 1000);
// Ticker -> Trunk followed model the engine renders, instead of its default
// pick (the `ValuatumDataSources` FMP model). For a company whose statements
// were imported into a `ValuatumData` model alongside the FMP one. Sent as
// `params.fid`; revisions inherit the parent job's params, so they stay on it.
const ENGINE_FID_BY_TICKER = fidMapEnv('ENGINE_FID_BY_TICKER');
const ADMIN_NOTIFY_ON_SUCCESS = boolEnv('ADMIN_NOTIFY_ON_SUCCESS', true);
// Phase 2 resale: when enabled, a delivered report is published immediately for
// resale (visible + resale price) instead of the Phase 1 hidden email-only write.
// RESALE_PRICE_EUR is set by the business and should always be set: leaving it
// unset falls back to the catalog age tiers, which every real catalog report
// overrides with an explicit sidecar price, so the fallback would undercut them.
// See the reaper (server/reaper.js) for retention/deletion.
const RESALE_ENABLED = boolEnv('RESALE_ENABLED', false);
const RESALE_PRICE_EUR = floatEnv('RESALE_PRICE_EUR', null);

const PDF_BASE_URL = (process.env.REPORT_PDF_BASE_URL || 'https://files.aiequityreports.com/reports/pdfs').replace(/\/$/, '');
const SITE_URL = (process.env.SITE_URL || 'https://www.aiequityreports.com').replace(/\/$/, '');

function orderUrl(order) {
  return `${SITE_URL}/order/index.html?session_id=${encodeURIComponent(order.id)}`;
}

// Yahoo/FMP-style exchange suffix on the ticker (SYMBOL.EXCHANGE) -> a short
// market label (city, matching the existing Nordic style so the catalog market
// filter does not fragment) and the country. A US listing has no suffix.
const EXCHANGE_BY_SUFFIX = {
  // Nordics
  HE: 'Helsinki', ST: 'Stockholm', OL: 'Oslo', CO: 'Copenhagen', IC: 'Iceland',
  // Rest of Europe
  L: 'London', PA: 'Paris', AS: 'Amsterdam', BR: 'Brussels', DE: 'Frankfurt',
  F: 'Frankfurt', MI: 'Milan', MC: 'Madrid', SW: 'Zurich',
  // Americas
  TO: 'Toronto', V: 'Toronto', SA: 'Sao Paulo', SN: 'Santiago',
  // Asia-Pacific
  HK: 'Hong Kong', T: 'Tokyo', SS: 'Shanghai', SZ: 'Shenzhen',
  NS: 'Mumbai', BO: 'Mumbai', JK: 'Jakarta', TW: 'Taipei', AX: 'Sydney',
};
const COUNTRY_BY_SUFFIX = {
  HE: 'Finland', ST: 'Sweden', OL: 'Norway', CO: 'Denmark', IC: 'Iceland',
  L: 'United Kingdom', PA: 'France', AS: 'Netherlands', BR: 'Belgium',
  DE: 'Germany', F: 'Germany', MI: 'Italy', MC: 'Spain', SW: 'Switzerland',
  TO: 'Canada', V: 'Canada', SA: 'Brazil', SN: 'Chile',
  HK: 'Hong Kong', T: 'Japan', SS: 'China', SZ: 'China',
  NS: 'India', BO: 'India', JK: 'Indonesia', TW: 'Taiwan', AX: 'Australia',
};

function tickerSuffix(ticker) {
  const parts = String(ticker || '').split('.');
  return parts.length > 1 ? parts[parts.length - 1].toUpperCase() : '';
}

function deriveExchange(ticker) {
  const suffix = tickerSuffix(ticker);
  if (EXCHANGE_BY_SUFFIX[suffix]) return EXCHANGE_BY_SUFFIX[suffix];
  // No suffix = US listing (NYSE/Nasdaq, both New York); unknown suffix = raw.
  return suffix || 'New York';
}

function deriveCountry(ticker) {
  const suffix = tickerSuffix(ticker);
  if (COUNTRY_BY_SUFFIX[suffix]) return COUNTRY_BY_SUFFIX[suffix];
  return suffix ? '' : 'United States';
}

// Filesystem-safe company token for the report filename: strip diacritics and
// punctuation, PascalCase the words. "Stora Enso" -> "StoraEnso".
function companyToken(name) {
  const cleaned = String(name || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim();
  if (!cleaned) return 'Report';
  return cleaned.split(/\s+/).map(word => word.charAt(0).toUpperCase() + word.slice(1)).join('');
}

// Terminal failure: mark FAILED, tell the customer their report is not
// coming on its own, and email the admin to generate it manually. The
// customer email goes first so the admin notice can say whether it went out.
async function fail(order, reason) {
  await orders.update(order.id, {
    status: orders.STATUS.FAILED,
    error: reason,
    attempts: (order.attempts || 0) + 1,
  });
  console.warn('reconciler: order failed', { id: order.id, reason });

  // An order charged on delivery is not charged at all: release the card hold.
  let notCharged = false;
  if (order.captureOnDelivery) {
    try {
      const outcome = await paymentHold.release(order.paymentIntentId);
      await orders.update(order.id, { paymentHold: outcome, paymentHoldAt: new Date().toISOString() });
      notCharged = outcome !== 'already_settled';
    } catch (err) {
      console.warn('reconciler: releasing the card hold failed:', err.message);
      await email.reportError('reconciler: card hold not released', err, {
        orderId: order.id, paymentIntentId: order.paymentIntentId, customer: order.email,
        note: 'The order failed; release the authorization in the Stripe dashboard (it lapses by itself after 7 days).',
      });
    }
  }

  let customerNotified = false;
  if (order.email) {
    try {
      await email.sendGenerationFailedEmail(order.email, {
        company: order.companyName || order.ticker,
        ticker: order.ticker,
        orderUrl: (order.revisionsAllowed || 0) > 0 ? orderUrl(order) : null,
        notCharged,
      });
      customerNotified = true;
    } catch (err) {
      console.warn('reconciler: customer failure email failed:', err.message);
    }
  }
  try {
    await email.sendAdminNotification(
      {
        company: order.companyName, ticker: order.ticker, exchange: order.exchange,
        error: reason, orderId: order.id, customerNotified,
      },
      order.email,
    );
  } catch (err) {
    console.warn('reconciler: admin failure notice failed:', err.message);
    await email.reportError('reconciler: order failed', new Error(reason), { orderId: order.id, customer: order.email });
  }
}

// Claim a free PDF file name for `pdf`, taking the next _2/_3 suffix on
// collision. An atomic conditional create, so two workers racing on the same
// base name can never overwrite each other.
async function claimPdfFileName(fileBase, pdf) {
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    const candidate = `${fileBase}${attempt === 1 ? '' : `_${attempt}`}.pdf`;
    if (await pdfStore.putPdfIfAbsent(candidate, pdf)) return candidate;
  }
  throw new Error(`no free PDF name for ${fileBase} after 20 attempts`);
}

// DONE job -> download, publish (PDF + sidecar), email buyer, mark DELIVERED.
async function deliver(order, job) {
  if (!pdfStore) {
    // Thrown as a transient error: the order stays RENDERING and retries, the
    // admin gets emailed once attempts run out, and the stuck-order alarm
    // fires — all preferable to silently "publishing" to a local disk.
    throw new Error('REPORT_PDF_BUCKET is not set — cannot publish the delivered PDF');
  }

  const pdf = await engine.downloadPdf(job.s3Url);

  const now = new Date();
  const dd = String(now.getUTCDate()).padStart(2, '0');
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = now.getUTCFullYear();
  const dateToken = `${dd}${mm}${yyyy}`;
  const reportDateIso = `${yyyy}-${mm}-${dd}`;

  const fileBase = `${companyToken(order.companyName || order.ticker)}_${dateToken}`;
  const exchange = order.exchange || deriveExchange(order.ticker);
  const companyLabel = order.companyName || order.ticker;

  // Company + UTC date is the whole identity of a report, so a bare put here would let a
  // second same-day delivery (or an admin upload) silently replace the first. Claim a name
  // with an atomic conditional create instead, taking the next _2/_3 suffix on collision;
  // the suffix survives into the catalog id (tesla-07082026-2), so the second report becomes
  // a second catalog entry rather than an overwrite. A retry of this order after a crash
  // reuses the name it already claimed instead of claiming a duplicate.
  let pdfFileName = order.pdfFileName || null;
  if (pdfFileName) {
    await pdfStore.putPdf(pdfFileName, pdf);
  } else {
    // Transient by design if this throws: the order stays RENDERING and
    // retries next tick.
    pdfFileName = await claimPdfFileName(fileBase, pdf);
    await orders.update(order.id, { pdfFileName });
  }

  // Sidecar consumed by catalog.js at runtime. excludeFromFree always keeps a
  // paid report out of the free rotation; provenance links it back to the order
  // and engine job (and the reaper deletes only provenance-bearing reports).
  // Phase 1 writes it hidden (email-only); with RESALE_ENABLED it is published
  // for resale immediately -- hidden:false + forceVisible skips the catalog's
  // visibleAfterDays delay -- at the configured discount price.
  // Members' own reports stay private, except the unmodified first engine
  // output of a fresh generation reserved by a publishing analyst.
  const isPrivate = order.visibility === 'private';
  const publicEngineBase = order.publicEngineBase === true
    && order.origin === 'fresh'
    && !order.forkedFrom
    && !order.adminCopy
    && (!order.originalJobId || order.originalJobId === order.jobId)
    && job.reportQuality?.deliverable !== false;
  const resell = RESALE_ENABLED && (!isPrivate || publicEngineBase);

  const sidecar = {
    companyName: companyLabel,
    ticker: order.ticker || '',
    exchange,
    country: deriveCountry(order.ticker),
    sector: order.sector || undefined,
    reportDate: reportDateIso,
    description: `AI equity report for ${companyLabel}, generated ${reportDateIso}.`,
    tags: ['AI Equity Report', 'PDF'],
    hidden: !resell,
    publicationStatus: resell ? 'ready' : 'hidden',
    accessStatus: 'paid',
    excludeFromFree: true,
    provenance: { sessionId: order.id, jobId: order.jobId },
  };
  if (resell) {
    sidecar.forceVisible = true;
    // An explicit price matches how the existing catalog reports are written
    // (price on the sidecar, no priceLabel) and overrides the age tiers, which
    // the live catalog never falls back to. Leaving RESALE_PRICE_EUR unset would
    // price a resale report off the tiers and undercut the rest of the catalog.
    if (RESALE_PRICE_EUR != null) {
      sidecar.price = RESALE_PRICE_EUR;
    }
  }
  await pdfStore.writeSidecar(pdfFileName, sidecar);

  const pdfUrl = `${PDF_BASE_URL}/${encodeURIComponent(pdfFileName)}`;

  // Charged on delivery: capture the card hold now. The report goes out even
  // if the capture fails (an expired authorization is the business's loss, not
  // the buyer's); the admin is told to collect it.
  if (order.captureOnDelivery && !order.paymentHold) {
    try {
      const outcome = await paymentHold.capture(order.paymentIntentId);
      await orders.update(order.id, { paymentHold: outcome, paymentHoldAt: new Date().toISOString() });
    } catch (err) {
      console.warn('reconciler: capturing the card hold failed:', err.message);
      await orders.update(order.id, { paymentHold: 'capture_failed', paymentHoldAt: new Date().toISOString() });
      await email.reportError('reconciler: payment not captured', err, {
        orderId: order.id, paymentIntentId: order.paymentIntentId, customer: order.email,
        note: 'The report was delivered, but the card hold could not be captured. Collect the payment by hand.',
      });
    }
  }

  if (!order.email) {
    console.warn('reconciler: delivered PDF but order has no email', { id: order.id, pdfFileName });
  } else if (order.deliveredEmailAt) {
    // A previous invocation died between sending and marking DELIVERED; the
    // buyer already has (or is about to get) the email — don't send it twice.
    console.warn('reconciler: skipping buyer email, already sent', { id: order.id, at: order.deliveredEmailAt });
  } else {
    // Mark before sending so a crash mid-send cannot re-email on retry.
    await orders.update(order.id, { deliveredEmailAt: new Date().toISOString() });
    await email.sendReportEmail(order.email, {
      name: companyLabel,
      ticker: order.ticker,
      reportDate: reportDateIso,
      pdfUrl,
      orderUrl: orderUrl(order),
      revisionsAllowed: order.revisionsAllowed || 0,
    });
  }

  // Mark DELIVERED before the admin FYI: the buyer email already went out, and
  // DELIVERED removes the order from listPending so it is never re-processed.
  // originalPdfFileName is stamped once here and never overwritten by a later
  // revision, so the original PDF stays downloadable after pdfFileName moves on.
  // originalJobId likewise: version 1's engine job, which jobId stops being
  // after the first revision or edit. hasPreview records whether the engine
  // produced the editable HTML for this job, so the order page knows whether
  // to offer text editing without asking the engine on every load.
  await orders.update(order.id, {
    status: orders.STATUS.DELIVERED, pdfFileName, originalPdfFileName: pdfFileName, error: null,
    originalJobId: order.originalJobId || order.jobId,
    hasPreview: Boolean(job.previewUrl),
    marketFirst: job.pipeline === 'market-first',
    ...(job.reportQuality ? { reportQuality: job.reportQuality } : {}),
  });
  console.log('reconciler: delivered', { id: order.id, pdfFileName });

  if (publicEngineBase && resell) {
    try {
      const { dispatchReportPages } = require('./report-page-dispatch');
      const dispatched = await dispatchReportPages();
      if (!dispatched.dispatched) {
        console.warn('reconciler: report-page wake-up unavailable; scheduled sync will retry');
      }
    } catch (err) {
      // Delivery must not be retried just because page generation could not be
      // woken; the scheduled sync still sees the public catalog entry.
      console.warn('reconciler: report-page wake-up failed; scheduled sync will retry', err.message);
    }
  }

  if (ADMIN_NOTIFY_ON_SUCCESS) {
    try {
      await email.sendAdminDeliveryNotice({
        company: companyLabel, ticker: order.ticker, exchange, customerEmail: order.email, pdfUrl,
      });
    } catch (err) {
      console.warn('reconciler: admin delivery notice failed:', err.message);
    }
  }
}

// DONE revision job -> download into its OWN private PDF file (never
// overwrite order.pdfFileName in place: for a ready-origin order that name
// IS the shared public catalog file, and even a resold fresh-origin report
// must not have its public copy silently replaced by one customer's
// requested scenario). Always hidden — a forecast revision reflects one
// customer's scenario, never the analyst's base case, so it never enters
// resale or free rotation. Bumps revisionsUsed and goes back to DELIVERED.
//
// The same function delivers a finished hand edit (order.activeEdit set): the
// file handling is identical, but the history entry says the customer wrote
// the text, no email goes out (they did it themselves and are watching the
// page), and the revision allowance is untouched.
async function deliverRevision(order, job) {
  if (!pdfStore) {
    throw new Error('REPORT_PDF_BUCKET is not set — cannot publish the revised PDF');
  }
  const edit = order.activeEdit || null;

  const pdf = await engine.downloadPdf(job.s3Url);

  const now = new Date();
  const dd = String(now.getUTCDate()).padStart(2, '0');
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = now.getUTCFullYear();
  const dateToken = `${dd}${mm}${yyyy}`;
  const reportDateIso = `${yyyy}-${mm}-${dd}`;

  const companyLabel = order.companyName || order.ticker || 'Report';
  // Suffixed with the order id so a revised copy can never collide with (or
  // be mistaken for) the shared catalog file it started from.
  const fileBase = `${companyToken(companyLabel)}_${dateToken}_${edit ? 'edit' : 'rev'}-${order.id.slice(-8)}`;
  const pdfFileName = await claimPdfFileName(fileBase, pdf);

  // Best-effort: the engine itself treats the change memo as best-effort (it
  // may be absent even on a successful revision), so a fetch failure here
  // must not block delivery — the customer still gets their PDF, just
  // without the "what changed" writeup.
  let changes = null;
  if (job.changesUrl) {
    try {
      changes = await engine.fetchChangeMemo(job.changesUrl);
    } catch (err) {
      console.warn('reconciler: change memo fetch failed', { id: order.id, error: err.message });
    }
  }

  await pdfStore.writeSidecar(pdfFileName, {
    companyName: companyLabel,
    ticker: order.ticker || '',
    reportDate: reportDateIso,
    description: edit
      ? `Hand-edited report for ${companyLabel}, generated ${reportDateIso}.`
      : `Revised report for ${companyLabel}, generated ${reportDateIso}.`,
    tags: ['AI Equity Report', 'PDF', edit ? 'Hand-edited report' : 'Report revision'],
    hidden: true,
    publicationStatus: 'hidden',
    accessStatus: 'paid',
    excludeFromFree: true,
    provenance: {
      sessionId: order.id, jobId: job.jobId, revisionOf: order.jobId,
      ...(order.engineUsername?.startsWith('dot-report-') ? { engineUsername: order.engineUsername } : {}),
      ...(edit ? { editedBy: edit.editedBy || null } : {}),
    },
  });

  const pdfUrl = `${PDF_BASE_URL}/${encodeURIComponent(pdfFileName)}`;

  if (edit) {
    // No email for an edit: it took seconds and the customer is on the page.
  } else if (!order.email) {
    console.warn('reconciler: delivered revision but order has no email', { id: order.id, pdfFileName });
  } else {
    await email.sendReportRevisedEmail(order.email, {
      name: companyLabel,
      ticker: order.ticker,
      reportDate: reportDateIso,
      pdfUrl,
      orderUrl: orderUrl(order),
    });
  }

  // v1 is the original delivery (handled by deliver(), never appended here),
  // so the first entry through this function is v2.
  //
  // `kind` and `authorship` are what the order page labels a version by:
  // a `revision` is the AI's work from the customer's instructions (authorship
  // `ai`, or `mixed` when it kept hand-edited paragraphs from an earlier
  // version); an `edit` is the customer's own text (authorship `analyst`, the
  // engine's word for a person). An edit entry also keeps the edited fields
  // with their previous text so the page can show what changed side by side.
  const revisionEntry = {
    version: (order.revisionHistory?.length || 0) + 2,
    jobId: job.jobId,
    kind: edit ? 'edit' : 'revision',
    authorship: job.authorship || (edit ? 'analyst' : 'ai'),
    comments: edit ? '' : (order.activeRevisionComment || ''),
    pdfFileName,
    completedAt: job.completedAt || new Date().toISOString(),
    changes,
    ...(job.fit ? { fit: job.fit } : {}),
    ...(job.reportQuality ? { reportQuality: job.reportQuality } : {}),
    ...(edit ? {
      editedBy: edit.editedBy || '',
      editedFrom: edit.fromVersion || (order.revisionHistory?.length || 0) + 1,
      edits: Object.entries(edit.edits || {}).map(([pointer, after]) => ({
        pointer,
        before: Object.prototype.hasOwnProperty.call(edit.originals || {}, pointer) ? edit.originals[pointer] : null,
        after,
      })),
      ...(job.editWarnings ? { editWarnings: job.editWarnings } : {}),
    } : {}),
  };

  await orders.update(order.id, {
    status: orders.STATUS.DELIVERED,
    pdfFileName,
    jobId: job.jobId,
    hasPreview: Boolean(job.previewUrl),
    marketFirst: job.pipeline === 'market-first',
    // Recorded per delivery so a revision's new rating replaces the old one, and so a
    // published analysis can carry the rating it was published with.
    ...(job.recommendation ? { recommendation: job.recommendation } : {}),
    ...(job.targetPrice ? { targetPrice: job.targetPrice } : {}),
    revisionJobId: null,
    // An edit is free: it counts itself, never the paid allowance.
    ...(edit
      ? { editsUsed: (order.editsUsed || 0) + 1 }
      : { revisionsUsed: (order.revisionsUsed || 0) + 1 }),
    pendingRevisionComment: null,
    pendingValuationOverrides: null,
    pendingRevisionScope: null,
    pendingRevisionImages: null,
    activeRevisionComment: null,
    pendingEdit: null,
    activeEdit: null,
    revisionError: null,
    error: null,
    revisionHistory: [...(order.revisionHistory || []), revisionEntry],
  });
  console.log(edit ? 'reconciler: edit delivered' : 'reconciler: revision delivered', { id: order.id, pdfFileName });

  // Same FYI as a first delivery, for revisions only: an edit is the
  // customer's own text, free and unlimited, and would only add noise.
  if (!edit && ADMIN_NOTIFY_ON_SUCCESS) {
    try {
      await email.sendAdminRevisionNotice({
        company: companyLabel, ticker: order.ticker, customerEmail: order.email, pdfUrl,
        orderUrl: orderUrl(order),
        version: revisionEntry.version,
        revisionsUsed: (order.revisionsUsed || 0) + 1,
        revisionsAllowed: order.revisionsAllowed,
        comment: revisionEntry.comments,
      });
    } catch (err) {
      console.warn('reconciler: admin revision notice failed:', err.message);
    }
  }
}

// A revision that hard-fails is NOT terminal for the order and does not cost
// the customer their allowance: back to DELIVERED with the previous PDF and
// jobId untouched (revisionJobId — not jobId — held the failed attempt) and
// revisionError set, so they can retry or just keep what they already have.
// Bounded by the same per-order MAX_ATTEMPTS as any transient error.
async function failRevision(order, reason) {
  await orders.update(order.id, {
    status: orders.STATUS.DELIVERED,
    revisionJobId: null,
    pendingRevisionComment: null,
    pendingValuationOverrides: null,
    pendingRevisionScope: null,
    pendingRevisionImages: null,
    activeRevisionComment: null,
    pendingEdit: null,
    activeEdit: null,
    revisionError: reason,
    revisionAttempts: (order.revisionAttempts || 0) + 1,
  });
  console.warn('reconciler: revision failed, reverted to DELIVERED', { id: order.id, reason });

  // A hand edit that fails is shown on the page the customer is watching; a
  // requested revision may have been waiting for hours, so that one is emailed.
  // Both reach the admin: a failed engine run is always worth a look.
  const wasEdit = Boolean(order.pendingEdit || order.activeEdit);
  if (!wasEdit && order.email) {
    try {
      await email.sendRevisionFailedEmail(order.email, {
        company: order.companyName || order.ticker,
        ticker: order.ticker,
        orderUrl: orderUrl(order),
      });
    } catch (err) {
      console.warn('reconciler: customer revision-failed email failed:', err.message);
    }
  }
  await email.reportError(wasEdit ? 'reconciler: edit failed' : 'reconciler: revision failed', new Error(reason), {
    orderId: order.id,
    company: order.companyName,
    ticker: order.ticker,
    customer: order.email,
    revisionAttempts: (order.revisionAttempts || 0) + 1,
    note: wasEdit
      ? 'The order is back at DELIVERED with its previous PDF; the customer saw the error on the order page.'
      : 'The order is back at DELIVERED with its previous PDF; the customer was emailed and can retry.',
  });
}

// Poll engine.getJob(jobId) until DONE/FAILED, the poll budget (MAX_POLLS)
// runs out, or this invocation's window closes (POLL_WINDOW_MS=0 → exactly
// one poll per tick; the next sweep resumes from stored state). onDone/
// onFail decide what happens on completion. Shared by RENDERING (polls
// order.jobId) and REVISING (polls order.revisionJobId, so a failed revision
// leaves the previously-delivered order.jobId untouched and re-revisable).
async function pollEngineJob(order, jobId, onDone, onFail) {
  const windowDeadline = pollWindowDeadline();
  let polls = order.polls || 0;

  for (;;) {
    const job = await engine.getJob(jobId);

    if (job.status === 'DONE') {
      if (!job.s3Url) return; // presigned URL not minted yet; re-fetch next tick
      return onDone(order, job);
    }
    if (job.status === 'FAILED' || job.status === 'NOT_FOUND') {
      return onFail(order, `engine job ${job.status}${job.error ? `: ${job.error}` : ''}`);
    }

    // PENDING / RUNNING -> keep waiting, bounded by MAX_POLLS.
    polls += 1;
    if (polls > MAX_POLLS) {
      return onFail(order, `render did not finish within ${MAX_POLLS} polls`);
    }
    await orders.update(order.id, { polls });

    if (Date.now() + POLL_DELAY_MS >= windowDeadline) return;
    await new Promise(resolve => setTimeout(resolve, POLL_DELAY_MS));
  }
}

// Inside tick() each advance() makes one step and returns (tick() itself
// takes the orders in turns, see there): tickDeadline is then "now", so the
// poll loops below do one check and do not wait. Each order used to wait in
// a POLL_WINDOW_MS window of its own, so two waiting orders could outlast the
// worker's 10-minute timeout and the orders behind them sat idle.
// advance() called on its own (tests, tools) still gets a full window.
let tickDeadline = null;
function pollWindowDeadline() {
  const own = Date.now() + POLL_WINDOW_MS;
  return tickDeadline == null ? own : Math.min(own, tickDeadline);
}

// Gap fill outcomes (order.gapFillStatus, set once):
//   IMPORTED         the collector delivered missing periods to Trunk
//   PARTIAL          it delivered some, but planned periods were left out (e.g. it
//                    rejected the document it found); gapFill.notImported lists them
//   NOTHING_MISSING  Trunk already had every period the collector targets
//   UNAVAILABLE      nothing could be imported (no documents found, the run failed, ...)
//   TIMEOUT          still running after GAP_FILL_MAX_WAIT_MS
//   NO_ISIN          Wisdom has no company with the order's ticker and an ISIN
//                    (a new company's order carries its ISIN and never ends here)
//   NOT_CONFIGURED   the COLLECTOR_* env vars are missing
// order.gapFill keeps the working state: isin, name, ticker (a new company's
// candidate), startedAt (first request), requestedAt (latest request, re-sent
// while deferred or while positions remain), rounds, doneGroups (earlier
// rounds'), state, detail, groups, settleUntil, finishedAt.
const GAP_FILL_OK = new Set(['IMPORTED', 'NOTHING_MISSING']);

// Advances the gap fill of a NEW/IMPORTING order. Returns true once it has an
// outcome (the order may render), false to be called again on a later tick.
// Polls inside this invocation's window like pollEngineJob does.
async function advanceGapFill(order) {
  const gap = { ...(order.gapFill || {}) };
  const save = async (patch) => {
    Object.assign(gap, patch);
    await orders.update(order.id, { status: orders.STATUS.IMPORTING, gapFill: gap });
  };
  const finish = async (status, detail) => {
    Object.assign(gap, { detail: detail || gap.detail || '', finishedAt: new Date().toISOString() });
    await orders.update(order.id, { gapFillStatus: status, gapFill: gap });
    console.log('reconciler: gap fill finished', { id: order.id, ticker: order.ticker, status, detail: gap.detail });
    if (status === 'PARTIAL') {
      const periods = (gap.notImported || []).map(p => `${p.period} (${p.status}${p.detail ? `: ${p.detail}` : ''})`);
      await email.reportError('reconciler: gap fill was partial', new Error(
        `PARTIAL: not imported: ${periods.length ? periods.join('; ') : 'see the collector request row'}`), {
        orderId: order.id,
        company: order.companyName,
        ticker: order.ticker,
        isin: gap.isin,
        note: 'The report is rendered anyway. The periods listed above did not reach Trunk, so the report may show '
          + 'old or estimated figures for them, possibly labelled as actuals. Check the delivered PDF.',
      });
    } else if (!GAP_FILL_OK.has(status)) {
      await email.reportError('reconciler: gap fill did not complete', new Error(`${status}: ${gap.detail}`), {
        orderId: order.id,
        company: order.companyName,
        ticker: order.ticker,
        isin: gap.isin,
        note: order.newCompany
          ? 'A company Wisdom did not have: the order renders only if Wisdom has the company now, else it fails.'
          : 'The report is rendered anyway, from the model as it is in Trunk; it may be built on old figures.',
      });
    }
    return true;
  };

  if (!collector.isConfigured()) return finish('NOT_CONFIGURED', 'COLLECTOR_* env vars are not set');

  // Groups of earlier rounds (doneGroups) stay listed beside the current request's.
  const allGroups = result => [...(gap.doneGroups || []), ...(result.groups || [])];
  const entry = () => ({ isin: gap.isin, name: gap.name, ...(gap.ticker ? { ticker: gap.ticker } : {}) });
  // The model as it is before an import, to see afterwards that Trunk has saved it.
  const fingerprint = () => collector.modelFingerprint(gap.isin, ENGINE_FID_BY_TICKER[order.ticker]);
  if (!gap.startedAt) {
    // A new company's order brings its ISIN (and the listing as a candidate
    // ticker); any other order finds its ISIN in Wisdom by the ticker.
    const company = order.newCompany && order.isin
      ? { isin: order.isin, name: order.companyName || '', ticker: order.ticker || '' }
      : await collector.resolveCompany(order.ticker);
    if (!company) return finish('NO_ISIN', `Wisdom has no company with ticker ${order.ticker} and a valid ISIN`);
    Object.assign(gap, { isin: company.isin, name: company.name, ...(company.ticker ? { ticker: company.ticker } : {}) });
    const modelBefore = await fingerprint();
    const requestedAt = await collector.requestGapFill(entry());
    await save({ startedAt: requestedAt, requestedAt, modelBefore, state: 'waiting', resends: 0, rounds: 1 });
  }
  const maxWaitMs = order.newCompany ? CREATE_MAX_WAIT_MS : GAP_FILL_MAX_WAIT_MS;

  const windowDeadline = pollWindowDeadline();
  for (;;) {
    const now = Date.now();
    if (gap.settleUntil) {
      // Saved once the model differs from the one before the import and has
      // stayed the same for two looks (not read in the middle of the save).
      const modelNow = gap.modelBefore == null ? null : await fingerprint();
      const saved = Boolean(modelNow) && modelNow !== gap.modelBefore && modelNow === gap.modelNow;
      if (saved || now >= Date.parse(gap.settleUntil)) {
        Object.assign(gap, { modelSaved: saved });
        return finish(gap.partial ? 'PARTIAL' : 'IMPORTED', gap.detail);
      }
      if (modelNow && modelNow !== gap.modelNow) await save({ modelNow });
    } else {
      const result = await collector.checkGapFill(gap.isin, gap.requestedAt, now);
      if (result.state === 'imported' && result.more && (gap.rounds || 1) < GAP_FILL_MAX_ROUNDS) {
        // The group is in Trunk but the collector has more positions than one
        // group carries (a new company's history): ask for the next group.
        const requestedAt = await collector.requestGapFill(entry());
        const doneGroups = [...(gap.doneGroups || []), ...(result.groups || [])];
        await save({ requestedAt, state: 'running', detail: result.detail, rounds: (gap.rounds || 1) + 1, doneGroups, groups: doneGroups });
        continue;
      }
      if (result.state === 'imported') {
        await save({
          state: result.state, detail: result.detail, groups: allGroups(result),
          ...(result.partial ? { partial: true, notImported: result.notImported || [] } : {}),
          settleUntil: new Date(now + GAP_FILL_SETTLE_MS).toISOString(),
        });
        continue;
      }
      if (result.state === 'nothing_missing') return finish('NOTHING_MISSING', result.detail);
      if (result.state === 'unavailable') return finish('UNAVAILABLE', result.detail);
      if (result.state === 'deferred' && now - Date.parse(gap.requestedAt) >= GAP_FILL_RESEND_MS) {
        // Another import of this company (often the collector's own import of a
        // just-published report) is in flight; ask again so that our request
        // plans against what it delivered.
        const requestedAt = await collector.requestGapFill(entry());
        await save({ requestedAt, state: 'deferred', detail: result.detail, resends: (gap.resends || 0) + 1 });
      } else if (result.state !== gap.state || result.detail !== gap.detail) {
        // Submitted, not yet delivered: the latest model without this group
        // (an earlier round, or another import, may have been saved since).
        const modelBefore = result.state === 'importing' ? await fingerprint() : null;
        await save({
          state: result.state, detail: result.detail || '', groups: allGroups(result),
          ...(modelBefore != null ? { modelBefore } : {}),
        });
      }
      if (now - Date.parse(gap.startedAt) >= maxWaitMs) {
        return finish('TIMEOUT', `still ${gap.state} after ${Math.round(maxWaitMs / 60000)} min: ${gap.detail}`);
      }
    }

    const delay = gap.settleUntil
      ? Math.max(0, Math.min(GAP_FILL_POLL_DELAY_MS, Date.parse(gap.settleUntil) - Date.now()))
      : GAP_FILL_POLL_DELAY_MS;
    if (Date.now() + delay >= windowDeadline) return false;
    await new Promise(resolve => setTimeout(resolve, delay));
  }
}

// After a new company's gap fill: the company Trunk now holds under the order's
// ISIN, whose ticker the engine looks it up by (the collector may have verified
// another listing than the one the buyer picked). After a delivered import Trunk
// is still saving the model, so a missing company is waited for
// (CREATE_SAVE_WAIT_MS); otherwise no company means the creation did not happen,
// and there is nothing to render: the order fails (and, charged on delivery, is
// not charged). Returns the updated order, or null after fail() or while waiting
// (the next sweep looks again).
// A Wisdom error throws: transient, retried on the next sweep.
async function adoptCreatedCompany(order) {
  const gap = order.gapFill || {};
  const delivered = ['IMPORTED', 'PARTIAL'].includes(order.gapFillStatus) ? Date.parse(gap.finishedAt) : NaN;
  const saveDeadline = delivered + CREATE_SAVE_WAIT_MS;
  const windowDeadline = pollWindowDeadline();
  let company = await collector.resolveByIsin(order.isin);
  while (!company && Date.now() < saveDeadline) {
    if (Date.now() + GAP_FILL_POLL_DELAY_MS >= windowDeadline) return null;
    await new Promise(resolve => setTimeout(resolve, GAP_FILL_POLL_DELAY_MS));
    company = await collector.resolveByIsin(order.isin);
  }
  if (!company) {
    await fail(order, `the company was not created in Wisdom from ISIN ${order.isin} `
      + `(gap fill ${order.gapFillStatus || 'not run'}${gap.detail ? `: ${gap.detail}` : ''})`);
    return null;
  }
  if (company.ticker !== order.ticker) {
    await orders.update(order.id, { ticker: company.ticker, requestedTicker: order.ticker });
    console.log('reconciler: new company created', { id: order.id, isin: order.isin, ticker: company.ticker, requested: order.ticker });
    return { ...order, ticker: company.ticker, requestedTicker: order.ticker };
  }
  return order;
}

// Advance one order by one step. Throwing signals a TRANSIENT error (network,
// etc.) -> the order keeps its status and is retried next tick until MAX_ATTEMPTS.
// Terminal problems call fail() and return.
async function advance(order) {
  // Revision retries are bounded by their own counter, reset per revision
  // request (claimRevision): exhausting it must not flip an already-
  // delivered order to the terminal FAILED status the generation path uses.
  if (order.status === orders.STATUS.REVISING) {
    if ((order.revisionAttempts || 0) >= MAX_ATTEMPTS) {
      return failRevision(order, `exceeded ${MAX_ATTEMPTS} retry attempts (last error: ${order.revisionError || 'unknown'})`);
    }
  } else if ((order.attempts || 0) >= MAX_ATTEMPTS) {
    return fail(order, `exceeded ${MAX_ATTEMPTS} retry attempts (last error: ${order.error || 'unknown'})`);
  }

  if (order.status === orders.STATUS.NEW || order.status === orders.STATUS.IMPORTING) {
    if (!order.ticker && !(order.newCompany && order.isin)) return fail(order, 'no ticker resolved for this order');

    // Gap fill before rendering (flag-gated); returns false while it is still running.
    if (GAP_FILL_ENABLED && order.gapFillStatus == null) {
      const finished = await advanceGapFill(order);
      if (!finished) return;
      order = (await orders.get(order.id)) || order;
    } else if (FRESH_IMPORT_ENABLED && !GAP_FILL_ENABLED && order.importStatus == null) {
      // Optional fresh FMP import before rendering (Task E, flag-gated).
      await orders.update(order.id, { status: orders.STATUS.IMPORTING });
      const outcome = await fmp.fmpImport(order.ticker); // blocking, terminal
      if (outcome.status === 'FAILED') {
        return fail(order, `FMP import failed: ${outcome.message || 'unknown error'}`);
      }
      if (outcome.status === 'TIMEOUT') {
        // Worker still running server-side; leave in IMPORTING and retry (a
        // later call will SKIP quickly once the import has finished).
        await orders.update(order.id, { attempts: (order.attempts || 0) + 1 });
        return;
      }
      await orders.update(order.id, { importStatus: outcome.status }); // SUCCESS | SKIPPED
    }

    // A new company renders only once Wisdom has it, under Trunk's ticker.
    if (order.newCompany) {
      order = await adoptCreatedCompany(order);
      if (!order) return;
    }

    const fid = ENGINE_FID_BY_TICKER[order.ticker];
    const { jobId } = await engine.submitJob({
      companyCode: order.ticker,
      ...(fid ? { params: { fid } } : {}),
    });
    await orders.update(order.id, { status: orders.STATUS.RENDERING, jobId, polls: 0, error: null });
    order = { ...order, status: orders.STATUS.RENDERING, jobId, polls: 0 };
    // Fall through: with a poll window configured, start polling immediately.
    if (POLL_WINDOW_MS <= 0) return;
  }

  if (order.status === orders.STATUS.RENDERING) {
    if (!order.jobId) return fail(order, 'order is RENDERING but has no jobId');
    return pollEngineJob(order, order.jobId, deliver, fail);
  }

  if (order.status === orders.STATUS.REVISING) {
    // A customer's POST /edits claimed the order and stashed their edited
    // text; submit it to the engine's edit endpoint before polling. Same
    // bookkeeping as a comment revision below: order.jobId stays the base,
    // revisionJobId tracks the attempt. A 409 from the engine is terminal for
    // this edit (the base has no saved data to edit), not a transient error.
    if (order.pendingEdit) {
      if (!order.jobId) return failRevision(order, 'order is REVISING but has no base jobId to edit');

      const edit = order.pendingEdit;
      let revisionJobId;
      try {
        ({ jobId: revisionJobId } = await engine.submitEdit({
          parentJobId: order.jobId,
          ...(order.engineUsername ? { username: order.engineUsername } : {}),
          edits: edit.edits,
          editedBy: edit.editedBy || order.analystName || undefined,
        }));
      } catch (err) {
        if (err.status === 409) {
          return failRevision(order, 'This report was generated before text editing was supported, so it cannot be edited. '
            + 'Request a revision or generate a new report instead.');
        }
        throw err;
      }
      await orders.update(order.id, {
        revisionJobId, pendingEdit: null, activeEdit: edit, polls: 0, error: null,
      });
      order = { ...order, revisionJobId, pendingEdit: null, activeEdit: edit, polls: 0 };
      if (POLL_WINDOW_MS <= 0) return;
    }

    // A customer's POST /revisions claimed the order (DELIVERED -> REVISING)
    // and stashed their comment; this is the first tick to see it, so submit
    // it to the engine before polling. order.jobId is the last *delivered*
    // job — the base to revise from — and is left untouched here; only
    // revisionJobId tracks this in-flight attempt.
    if (order.pendingRevisionComment) {
      if (!order.jobId) return failRevision(order, 'order is REVISING but has no base jobId to revise');

      const comments = order.pendingRevisionComment;
      // A locked what-if rides as a narrative revision: the model is not
      // changed, the report is rewritten on the customer's rows.
      const valuationOverrides = order.pendingValuationOverrides || null;
      // Images sent with the comment (revision-images.js); the engine places each on the page the comment names.
      const images = order.pendingRevisionImages?.length ? await revisionImages.loadImages(order.pendingRevisionImages) : [];
      let revisionJobId;
      try {
        ({ jobId: revisionJobId } = await engine.submitRevision({
          parentJobId: order.jobId,
          comments,
          scope: valuationOverrides ? 'narrative' : (order.pendingRevisionScope || 'estimates'),
          ...(valuationOverrides ? { valuationOverrides } : {}),
          ...(images.length ? { images } : {}),
          // A hand-attached job is owned by whoever submitted it, not the shop.
          ...(order.engineUsername ? { username: order.engineUsername } : {}),
          // Only a member generation carries a name: a revised report says who
          // steered it, an unrevised or shop report stays engine-only.
          analystName: order.analystName || undefined,
          // The customer's revised forecast is kept in their own model for this
          // company, so their later revisions update it instead of adding models.
          endUserEmail: order.email || undefined,
        }));
      } catch (err) {
        // The engine refused the request (400/403/409; not a timeout or rate
        // limit): the same request is refused again on every sweep, so fail
        // the round now. The customer is emailed and keeps the round; the
        // admin gets the engine's reason.
        if (err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) return failRevision(order, err.message);
        throw err;
      }
      await orders.update(order.id, {
        revisionJobId, pendingRevisionComment: null, pendingValuationOverrides: null, pendingRevisionScope: null, pendingRevisionImages: null, activeRevisionComment: comments, polls: 0, error: null,
      });
      order = { ...order, revisionJobId, pendingRevisionComment: null, pendingValuationOverrides: null, pendingRevisionScope: null, pendingRevisionImages: null, activeRevisionComment: comments, polls: 0 };
      // Fall through: with a poll window configured, start polling immediately.
      if (POLL_WINDOW_MS <= 0) return;
    }

    if (!order.revisionJobId) return failRevision(order, 'order is REVISING but has no revisionJobId');
    return pollEngineJob(order, order.revisionJobId, deliverRevision, failRevision);
  }
}

let running = false;

// CloudWatch Embedded Metric Format (no SDK, no extra IAM): one log line per
// tick carrying the failed/stuck gauges the CloudWatch alarms watch.
function emitOrderMetrics(allOrders, now = new Date()) {
  const dayAgo = now.getTime() - 24 * 60 * 60 * 1000;
  const stuckCutoff = now.getTime() - STUCK_AFTER_MINUTES * 60 * 1000;

  const failedRecent = allOrders.filter(order =>
    order.status === orders.STATUS.FAILED &&
    (Date.parse(order.updatedAt) || 0) >= dayAgo,
  ).length;
  const createStuckCutoff = now.getTime() - CREATE_STUCK_AFTER_MINUTES * 60 * 1000;
  const stuck = allOrders.filter(order =>
    (order.status === orders.STATUS.NEW || order.status === orders.STATUS.IMPORTING) &&
    (Date.parse(order.createdAt) || 0) <= (order.newCompany ? createStuckCutoff : stuckCutoff),
  ).length;

  console.log(JSON.stringify({
    _aws: {
      Timestamp: now.getTime(),
      CloudWatchMetrics: [{
        Namespace: 'AiEquityReports',
        Dimensions: [['Stage']],
        Metrics: [{ Name: 'OrdersFailedRecent' }, { Name: 'OrdersStuck' }],
      }],
    },
    Stage: process.env.STAGE || 'prod',
    OrdersFailedRecent: failedRecent,
    OrdersStuck: stuck,
  }));
}

// Advances one order; a thrown error is transient (see advance()). Returns
// false when the order hit one, so the same tick does not retry it.
async function advanceSafely(order) {
  try {
    await advance(order);
    return true;
  } catch (err) {
    // Transient: bump attempts, keep status, retry next tick. A REVISING
    // order tracks this against revisionAttempts/revisionError instead —
    // see the note in advance().
    console.error(`reconciler: transient error on order ${order.id}:`, err.message);
    // Alert once, on the first failed attempt: the retries are silent and
    // running out of them takes the failure path, which emails on its own.
    const attempt = (order.status === orders.STATUS.REVISING ? order.revisionAttempts : order.attempts) || 0;
    if (attempt === 0) {
      await email.reportError('reconciler: transient error', err, {
        orderId: order.id,
        status: order.status,
        company: order.companyName,
        ticker: order.ticker,
        customer: order.email,
        note: `Retried on each 5-minute sweep, up to ${MAX_ATTEMPTS} attempts; further retries are not emailed.`,
      });
    }
    try {
      if (order.status === orders.STATUS.REVISING) {
        await orders.update(order.id, {
          revisionError: err.message,
          revisionAttempts: (order.revisionAttempts || 0) + 1,
        });
      } else {
        await orders.update(order.id, { error: err.message, attempts: (order.attempts || 0) + 1 });
      }
    } catch (updateErr) {
      console.error('reconciler: could not record error for', order.id, updateErr.message);
    }
  }
  return false;
}

// One reconciliation pass over all pending orders. Single-flight: a pass already
// in progress makes this a no-op (returns false). (In Lambda the real guard is
// reserved concurrency 1; this stays as a harmless second line of defense.)
//
// Within the tick's poll window the orders take turns: each pass gives every
// pending order one step without waiting (a new order sends its gap-fill
// request, a waiting gap fill or render is checked once), then the tick pauses
// RECONCILER_POLL_DELAY_MS and passes again. Every pending order is checked
// about every 20 s however many there are, and no order waits for another's.
async function tick() {
  if (running) return false;
  running = true;
  const windowEnd = Date.now() + POLL_WINDOW_MS;
  try {
    const erred = new Set();
    for (;;) {
      tickDeadline = Date.now(); // one step per order: nothing waits inside advance()
      const pending = (await orders.listPending()).filter(order => !erred.has(order.id));
      for (const order of pending) {
        if (!(await advanceSafely(order))) erred.add(order.id);
      }
      const remaining = windowEnd - Date.now();
      if (pending.length === 0 || remaining <= POLL_DELAY_MS) break;
      await new Promise(resolve => setTimeout(resolve, POLL_DELAY_MS));
    }

    if (EMIT_ORDER_METRICS) {
      try {
        emitOrderMetrics(await orders.list());
      } catch (err) {
        console.warn('reconciler: metrics emission failed:', err.message);
      }
    }
    return true;
  } finally {
    tickDeadline = null;
    running = false;
  }
}

function start() {
  if (!process.env.PDF_ENGINE_URL) {
    console.warn('Reconciler not started: PDF_ENGINE_URL is not set');
    return null;
  }
  console.log(
    `Reconciler started (interval ${INTERVAL_MS}ms, gap fill ${GAP_FILL_ENABLED ? 'ON' : 'off'}, fresh import ${FRESH_IMPORT_ENABLED ? 'ON' : 'off'}, ` +
    `admin-on-success ${ADMIN_NOTIFY_ON_SUCCESS ? 'on' : 'off'}, resale ${RESALE_ENABLED ? 'ON' : 'off'})`,
  );
  const timer = setInterval(() => {
    tick().catch(err => console.error('reconciler: tick error:', err.message));
  }, INTERVAL_MS);
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = {
  start, tick, advance, emitOrderMetrics,
  deliver, fail,
  deliverRevision, failRevision,
  companyToken, deriveExchange, deriveCountry,
};
