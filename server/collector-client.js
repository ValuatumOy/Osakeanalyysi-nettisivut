// Gap fill before rendering: asks wisdom-data-collector to import the
// company's missing report periods into Trunk, then reports when that is done.
//
// Replaces the FMP fresh import (fmp-client.js), which has been off in prod
// since 29 October 2026: Wisdom's statements now come from the PDF data import
// (the `ValuatumData` analyst), and an FMP import would create a second model
// under the FMP analyst instead of updating the one the engine reads. The
// collector only imports new releases on its own schedule, so a company that
// has not reported since then can still have a model that is a year old. This
// fills those gaps for the company being ordered.
//
// The protocol is the one Trunk's "Valuatum data import" page uses
// (valubuild-trunk PdfDataImportTriggerService / PdfDataImportStatusReader;
// wisdom-data-collector docs/report-import.md §17.15):
//
//  1. Invoke the lane's report-importer Lambda ASYNCHRONOUSLY with
//     {"backfill": {"companies": [{isin, name}]}, "scope": {"enable": [isin]}}.
//     A synchronous call can time out on the client and be retried, which runs
//     the import twice (the collector's landmine 38), so retries are off too.
//  2. The invoke returns only 202. The collector writes a request row to its
//     report-import table at pk=I#<isin>, sk=REQ#<run started_at>; this
//     request's row is the earliest one with run_mode "execute" that started
//     after the invoke (minus clock skew).
//  3. A "submitted" request names its import groups; each group's row in
//     pdf-dataimport-equity-import-groups-<env> says when it has been
//     processed and delivered to Trunk.
//
// The ticker is not sent for a company Trunk has: a gap fill needs only the
// ISIN, and the collector refuses an entry whose ticker is not in Yahoo form
// (e.g. BRK.B). For a company Trunk does not have yet (an order from the global
// search, server/global-search.js) the same request creates it (§17.7: the
// collector routes an ISIN with no Trunk company to creation), and the chosen
// listing goes along as a candidate ticker, which the collector's identity
// resolver checks against the ISIN before using (§17.15, "Requested identity").
//
// A creation can wait for the identity resolver (request_status "waiting",
// §17.18): the collector resumes it by itself and writes a new REQ# row for the
// resumed run, so checkGapFill follows a waiting row to the rows after it. A
// creation is also bigger than one import group (five years plus quarters): a
// submitted request says when positions remain, and the caller sends it again
// once the group is delivered (`more`).

// The AWS SDK is required lazily, as in server/aws/clients.js, so loading this
// module never needs it (the local Express server runs without the SDK).
const { fetchWisdom, fetchModelData } = require('./search');

const IMPORTER_FUNCTION = () => process.env.COLLECTOR_IMPORTER_FUNCTION || '';
const REPORT_IMPORT_TABLE = () => process.env.COLLECTOR_REPORT_IMPORT_TABLE || '';
const IMPORT_GROUPS_TABLE = () => process.env.COLLECTOR_IMPORT_GROUPS_TABLE || '';

// How much earlier than our invoke the collector's clock may put the run start
// (Trunk uses the same 2 minutes).
const CLOCK_SKEW_MS = 2 * 60 * 1000;
// A request row still "running" this long after its last update belongs to a
// run that died (Lambda timeout is 5 minutes; Trunk uses 15).
const REQUEST_DIED_AFTER_MS = 15 * 60 * 1000;

const ISIN_RE = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;

// Request statuses that end the request without anything to wait for.
const NOTHING_MISSING = new Set(['satisfied', 'choose']);
const NOT_FILLABLE = new Set(['exhausted', 'no_documents', 'skipped', 'rejected', 'failed']);

let lambdaClient;
function lambda() {
  if (!lambdaClient) {
    const { LambdaClient } = require('@aws-sdk/client-lambda');
    // Never retry: if a timed-out invoke was in fact accepted, a retry is a second import run.
    lambdaClient = new LambdaClient({ maxAttempts: 1 });
  }
  return lambdaClient;
}

function isConfigured() {
  return Boolean(IMPORTER_FUNCTION() && REPORT_IMPORT_TABLE() && IMPORT_GROUPS_TABLE());
}

// The order's ticker -> { isin, name } from Wisdom (companyCode is the ISIN).
// Only an exact ticker match counts (the endpoint prefix-matches); when several
// companies share it, the one with a `ValuatumData` model wins, as in the engine.
// Returns null when Wisdom has no such company or no valid ISIN for it.
async function resolveCompany(ticker) {
  const wanted = String(ticker || '').trim().toUpperCase();
  if (!wanted) return null;
  const rows = (await fetchWisdom('ticker', wanted))
    .filter(row => String(row.ticker || '').trim().toUpperCase() === wanted)
    .filter(row => ISIN_RE.test(String(row.companyCode || '').trim().toUpperCase()));
  if (rows.length === 0) return null;
  const preferred = rows.find(row => (row.models || []).some(m => m.analystName === 'ValuatumData')) || rows[0];
  return {
    isin: String(preferred.companyCode).trim().toUpperCase(),
    name: String(preferred.companyName || '').trim(),
  };
}

// A ticker the collector accepts as a candidate: STEM[.SUFFIX] in Yahoo form.
const YAHOO_TICKER_RE = /^[A-Z0-9][A-Z0-9-]*(\.[A-Z]{1,4})?$/;

function payloadFor({ isin, name, ticker }) {
  const entry = { isin };
  if (name) entry.name = name;
  const candidate = String(ticker || '').trim().toUpperCase();
  // A suffix on a US ISIN is refused by the collector, so a US listing goes bare.
  if (candidate && YAHOO_TICKER_RE.test(candidate) && !(isin.startsWith('US') && candidate.includes('.'))) {
    entry.ticker = candidate;
  }
  return { backfill: { companies: [entry] }, scope: { enable: [isin] } };
}

// The Trunk the stage's collector lane writes to: Wisdom unless TRUNK_REST_BASE
// names another (the test stage: trunkdev, with its own TRUNK_API_TOKEN).
function trunkTarget() {
  return process.env.TRUNK_REST_BASE
    ? { base: process.env.TRUNK_REST_BASE, token: process.env.TRUNK_API_TOKEN }
    : {};
}

// Trunk's company for an ISIN, once the gap fill has created it: { ticker, name }
// of the company the engine will render (a `ValuatumData` model wins, as in
// resolveCompany), or null while Wisdom has none.
async function resolveByIsin(isin) {
  const wanted = String(isin || '').trim().toUpperCase();
  if (!ISIN_RE.test(wanted)) return null;
  const target = trunkTarget();
  const rows = (await fetchWisdom('code', wanted, target))
    .filter(row => String(row.companyCode || '').trim().toUpperCase() === wanted)
    // Trunk creates the company before it saves the model the engine renders from.
    .filter(row => String(row.ticker || '').trim() && (row.models || []).length > 0);
  if (rows.length === 0) return null;
  const preferred = rows.find(row => (row.models || []).some(m => m.analystName === 'ValuatumData')) || rows[0];
  return {
    ticker: String(preferred.ticker).trim().toUpperCase(),
    name: String(preferred.companyName || '').trim(),
  };
}

// The figures an import of statements changes, at every period the model holds.
// Prices and the ratios built on them are left out: they move without an import.
const STATEMENT_VARIABLES = ['ns', 'ebit', 'dep_total', 'net_earnings', 'equity_total', 'bs_total_assets', 'history'];

// A fingerprint of the statement figures in the model the engine renders, to see
// when Trunk has saved a delivered import: it changes with the save. (Trunk's
// REST API does not give a model's save time; `recommendation.lastUpdated` stays
// as it was.) '' when the company has no such model yet, null when the model
// could not be read: the caller then goes by time alone. Never throws.
async function modelFingerprint(isin, pinnedFid) {
  try {
    const target = trunkTarget();
    let fid = pinnedFid;
    if (!fid) {
      const wanted = String(isin || '').trim().toUpperCase();
      const models = (await fetchWisdom('code', wanted, target))
        .filter(row => String(row.companyCode || '').trim().toUpperCase() === wanted)
        .flatMap(row => row.models || []);
      const model = models.find(m => m.analystName === 'ValuatumData');
      if (!model) return '';
      fid = model.followedModelId;
    }
    if (!fid) return null;
    const data = await fetchModelData(fid, target);
    if (!data || !data.dataMap) return null;
    const figures = Object.keys(data.dataMap).sort()
      .map(position => [position, ...STATEMENT_VARIABLES.map(name => data.dataMap[position][name] ?? null)]);
    return require('node:crypto').createHash('sha256')
      .update(JSON.stringify([fid, data.currentYear, figures])).digest('hex').slice(0, 16);
  } catch (err) {
    console.warn('collector-client: could not read the model to see whether it is saved:', err.message);
    return null;
  }
}

// Starts a gap fill. Returns the ISO time taken just before the invoke; the
// collector's run starts after it, which is what readRequest() matches on.
async function requestGapFill(company) {
  if (!isConfigured()) throw new Error('gap fill is not configured (COLLECTOR_* env vars)');
  const requestedAt = new Date().toISOString();
  const { InvokeCommand } = require('@aws-sdk/client-lambda');
  const res = await lambda().send(new InvokeCommand({
    FunctionName: IMPORTER_FUNCTION(),
    InvocationType: 'Event',
    Payload: Buffer.from(JSON.stringify(payloadFor(company))),
  }));
  if (res.StatusCode !== 202) {
    throw new Error(`gap fill invoke returned ${res.StatusCode}, expected 202`);
  }
  return requestedAt;
}

// This request's REQ# row: the earliest execute-mode row that started no more
// than CLOCK_SKEW_MS before the invoke. Null until the importer has picked the
// request up (it may be busy with a scheduled run first). A row that ended
// `waiting` is followed to the next one: the collector resumes the request in a
// run of its own, which writes a new row (§17.18).
async function readRequest(isin, requestedAt) {
  const { QueryCommand } = require('@aws-sdk/lib-dynamodb');
  const { dynamo } = require('./aws/clients');
  const from = new Date(Date.parse(requestedAt) - CLOCK_SKEW_MS).toISOString();
  const res = await dynamo().send(new QueryCommand({
    TableName: REPORT_IMPORT_TABLE(),
    KeyConditionExpression: 'pk = :pk AND sk BETWEEN :from AND :to',
    ExpressionAttributeValues: { ':pk': `I#${isin}`, ':from': `REQ#${from}`, ':to': 'REQ#~' },
  }));
  const rows = (res.Items || [])
    .filter(row => (row.run_mode || 'execute') === 'execute')
    .sort((a, b) => String(a.sk).localeCompare(String(b.sk)));
  let at = 0;
  while (rows[at] && rows[at].request_status === 'waiting' && rows[at + 1]) at += 1;
  return rows[at] || null;
}

async function readGroup(importGroupId) {
  const { GetCommand } = require('@aws-sdk/lib-dynamodb');
  const { dynamo } = require('./aws/clients');
  const res = await dynamo().send(new GetCommand({
    TableName: IMPORT_GROUPS_TABLE(),
    Key: { importGroupId },
  }));
  return res.Item || null;
}

// 'I#annual#2025' -> 'FY2025', 'I#quarterly#20254' -> 'Q4/2025'; anything else as it is.
function positionLabel(sk) {
  const [, kind, period] = String(sk).split('#');
  if (kind === 'annual' && /^\d{4}$/.test(period || '')) return `FY${period}`;
  if (kind === 'quarterly' && /^\d{5}$/.test(period || '')) return `Q${period.slice(4)}/${period.slice(0, 4)}`;
  return String(sk).replace(/^I#/, '');
}

// The planned periods this request did not get into Trunk: the collector keeps one
// unit row per period (pk I#<isin>, sk I#<kind>#<period>) and rewrites it on each
// run, so the rows this run touched (updated since it started) that are not
// 'imported' are the ones it left out, with the collector's reason.
async function readNotImported(isin, startedAt) {
  const { QueryCommand } = require('@aws-sdk/lib-dynamodb');
  const { dynamo } = require('./aws/clients');
  const res = await dynamo().send(new QueryCommand({
    TableName: REPORT_IMPORT_TABLE(),
    KeyConditionExpression: 'pk = :pk AND sk BETWEEN :from AND :to',
    ExpressionAttributeValues: { ':pk': `I#${isin}`, ':from': 'I#', ':to': 'I#~' },
  }));
  return (res.Items || [])
    .filter(row => String(row.sk).startsWith('I#'))
    .filter(row => !startedAt || String(row.updated_at || '') >= startedAt)
    .filter(row => row.status !== 'imported')
    .sort((a, b) => String(a.sk).localeCompare(String(b.sk)))
    .map(row => ({ period: positionLabel(row.sk), status: row.status || '', detail: row.status_detail || '' }));
}

// Where a group is: done once processing failed or delivery ended. The
// consumer writes the row only when it starts, so a missing row is in progress.
function groupOutcome(group) {
  if (!group) return 'pending';
  if (group.processingStatus === 'FAILED') return 'failed';
  if (group.deliveryStatus === 'DELIVERED') return 'delivered';
  if (group.deliveryStatus === 'DELIVERY_FAILED') return 'failed';
  return 'pending';
}

// The state of the gap fill started at `requestedAt`:
//   waiting         no request row yet (the importer has not started it)
//   resolving       the collector waits for its identity resolver (a new company's
//                   verified ticker, industry or fiscal year end) and resumes by itself
//   running         the importer is planning or fetching
//   importing       groups submitted, not all finished
//   imported        every group finished and at least one was delivered to Trunk;
//                   `partial: true` (+ `notImported` periods) when not everything planned got in;
//                   `more: true` when positions remain beyond this group (send the request again)
//   nothing_missing Trunk already has every period the planner targets
//   deferred        another import of the company is in flight; re-send later
//   unavailable     nothing could be imported (no documents, skipped, failed, ...)
// plus `detail` (the collector's words) and `groups` when there are any.
async function checkGapFill(isin, requestedAt, now = Date.now()) {
  const request = await readRequest(isin, requestedAt);
  if (!request) return { state: 'waiting' };

  const status = request.request_status;
  const detail = request.request_detail || '';
  if (status === 'running' || status === 'executing') {
    const last = Date.parse(request.updated_at || request.started_at || '') || now;
    if (now - last > REQUEST_DIED_AFTER_MS) {
      return { state: 'unavailable', detail: `the importer run died while ${status}` };
    }
    return { state: 'running', detail };
  }
  if (status === 'waiting') return { state: 'resolving', detail };
  if (NOTHING_MISSING.has(status)) return { state: 'nothing_missing', detail };
  if (status === 'deferred') return { state: 'deferred', detail };
  if (status === 'submitted') {
    const groupIds = request.import_group_ids || [];
    const outcomes = await Promise.all(groupIds.map(async id => groupOutcome(await readGroup(id))));
    const groups = groupIds.map((id, i) => ({ id, outcome: outcomes[i] }));
    if (outcomes.length === 0 || outcomes.includes('pending')) return { state: 'importing', detail, groups };
    if (!outcomes.includes('delivered')) return { state: 'unavailable', detail, groups };
    // Imported, but maybe not all of it: the collector planned documents it did
    // not submit (e.g. it rejected the PDF it found), or a group failed.
    const planned = Number(request.documents_planned);
    const submitted = Number(request.documents_submitted);
    const more = Number(request.documents_left) > 0 || /more positions remain/i.test(detail);
    const partial = (planned > submitted) || outcomes.includes('failed');
    if (!partial) return { state: 'imported', detail, groups, ...(more ? { more: true } : {}) };
    let notImported = [];
    try {
      notImported = await readNotImported(isin, request.started_at);
    } catch (err) {
      // Still partial; the alert only goes without the list of periods.
      console.warn('collector-client: could not list the periods not imported:', err.message);
    }
    return { state: 'imported', detail, groups, partial: true, notImported, ...(more ? { more: true } : {}) };
  }
  if (NOT_FILLABLE.has(status)) return { state: 'unavailable', detail: `${status}: ${detail}` };
  // A status this client does not know (a newer collector): do not wait on it.
  return { state: 'unavailable', detail: `unknown request status ${status}: ${detail}` };
}

module.exports = {
  isConfigured, resolveCompany, resolveByIsin, modelFingerprint, requestGapFill, checkGapFill,
  // for tests
  payloadFor, groupOutcome, positionLabel,
};
