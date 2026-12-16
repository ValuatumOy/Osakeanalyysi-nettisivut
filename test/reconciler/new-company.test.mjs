import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

// An order for a company Wisdom does not have (from the global search): the gap
// fill creates it in Trunk from its ISIN, in as many import groups as the
// collector needs, and the order renders under Trunk's ticker once Wisdom has
// the company, or fails (and with a card hold, is not charged).
const require = createRequire(import.meta.url);

const RECONCILER_ID = require.resolve('../../server/reconciler.js');
const ORDERS_ID = require.resolve('../../server/orders.js');
const ENGINE_ID = require.resolve('../../server/engine-client.js');
const EMAIL_ID = require.resolve('../../server/email.js');
const PDF_STORE_ID = require.resolve('../../server/aws/pdf-store.js');
const COLLECTOR_ID = require.resolve('../../server/collector-client.js');
const FMP_ID = require.resolve('../../server/fmp-client.js');
const HOLD_ID = require.resolve('../../server/payment-hold.js');
const CLIENTS_ID = require.resolve('../../server/aws/clients.js');
const SEARCH_ID = require.resolve('../../server/search.js');

const ISIN = 'JP3633400001';

// ── collector-client.js ─────────────────────────────────────────────────────

function loadClient(t, { rows = [], groups = {}, wisdom = [] } = {}) {
  const env = ['COLLECTOR_IMPORTER_FUNCTION', 'COLLECTOR_REPORT_IMPORT_TABLE', 'COLLECTOR_IMPORT_GROUPS_TABLE'];
  const saved = Object.fromEntries(env.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const key of env) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    for (const id of [COLLECTOR_ID, CLIENTS_ID, SEARCH_ID]) delete require.cache[id];
  });
  process.env.COLLECTOR_IMPORTER_FUNCTION = 'report-importer-prod';
  process.env.COLLECTOR_REPORT_IMPORT_TABLE = 'report-import';
  process.env.COLLECTOR_IMPORT_GROUPS_TABLE = 'groups';
  const wisdomCalls = [];
  const dynamo = {
    async send(command) {
      const input = command.input;
      if (input.KeyConditionExpression) {
        const from = input.ExpressionAttributeValues[':from'];
        return { Items: rows.filter(row => row.sk >= from) };
      }
      return { Item: groups[input.Key.importGroupId] };
    },
  };
  const inject = (id, exports) => { require.cache[id] = { id, filename: id, loaded: true, exports }; };
  inject(CLIENTS_ID, { dynamo: () => dynamo });
  inject(SEARCH_ID, { async fetchWisdom(param, value) { wisdomCalls.push([param, value]); return wisdom; } });
  delete require.cache[COLLECTOR_ID];
  return { client: require(COLLECTOR_ID), wisdomCalls };
}

const REQUESTED_AT = '2026-12-14T10:00:00.000Z';
const req = (startedAt, fields) => ({ pk: `I#${ISIN}`, sk: `REQ#${startedAt}`, run_mode: 'execute', ...fields });

test('a creation sends the chosen listing as a candidate ticker; a US ISIN never gets a suffix', (t) => {
  const { client } = loadClient(t);
  assert.deepEqual(client.payloadFor({ isin: ISIN, name: 'Toyota Motor Corp.', ticker: '7203.t' }), {
    backfill: { companies: [{ isin: ISIN, name: 'Toyota Motor Corp.', ticker: '7203.T' }] },
    scope: { enable: [ISIN] },
  });
  assert.deepEqual(client.payloadFor({ isin: 'US0378331005', ticker: 'AAPL.TO' }).backfill.companies[0], { isin: 'US0378331005' });
  assert.deepEqual(client.payloadFor({ isin: 'US0378331005', ticker: 'BRK.B' }).backfill.companies[0], { isin: 'US0378331005' });
});

test('a request waiting for the identity resolver is in progress, not final', async (t) => {
  const { client } = loadClient(t, {
    rows: [req('2026-12-14T10:00:05Z', { request_status: 'waiting', request_detail: 'waiting for a verified ticker' })],
  });
  const result = await client.checkGapFill(ISIN, REQUESTED_AT);
  assert.equal(result.state, 'resolving');
  assert.match(result.detail, /verified ticker/);
});

test('a waiting request is followed to the row of the run that resumed it', async (t) => {
  const { client } = loadClient(t, {
    rows: [
      req('2026-12-14T10:00:05Z', { request_status: 'waiting' }),
      req('2026-12-14T10:04:00Z', { request_status: 'submitted', import_group_ids: ['g1'], documents_planned: 6, documents_submitted: 6 }),
    ],
    groups: { g1: { deliveryStatus: 'DELIVERED' } },
  });
  const result = await client.checkGapFill(ISIN, REQUESTED_AT);
  assert.equal(result.state, 'imported');
  assert.equal(result.more, undefined);
});

test('a group that leaves positions for a later request says so', async (t) => {
  const { client } = loadClient(t, {
    rows: [req('2026-12-14T10:00:05Z', {
      request_status: 'submitted', import_group_ids: ['g1'], documents_planned: 6, documents_submitted: 6,
      request_detail: '6 documents submitted in group g1; more positions remain than one group carries; re-send the request once this group closes',
    })],
    groups: { g1: { deliveryStatus: 'DELIVERED' } },
  });
  const result = await client.checkGapFill(ISIN, REQUESTED_AT);
  assert.equal(result.state, 'imported');
  assert.equal(result.more, true);
});

test('resolveByIsin finds the created company by its ISIN, preferring the ValuatumData model', async (t) => {
  const { client, wisdomCalls } = loadClient(t, {
    wisdom: [
      { companyCode: ISIN, ticker: 'TOYOTA', companyName: 'Other line', models: [{ analystName: 'FMP' }] },
      { companyCode: ISIN, ticker: '7203.T', companyName: 'Toyota Motor Corporation', models: [{ analystName: 'ValuatumData' }] },
      { companyCode: 'JP0000000000', ticker: 'X', companyName: 'Prefix match' },
    ],
  });
  assert.deepEqual(await client.resolveByIsin(ISIN), { ticker: '7203.T', name: 'Toyota Motor Corporation' });
  assert.deepEqual(wisdomCalls, [['code', ISIN]]);
});

test('resolveByIsin does not take a company whose model Trunk has not saved yet', async (t) => {
  const { client } = loadClient(t, { wisdom: [{ companyCode: ISIN, ticker: '7203.T', companyName: 'Toyota', models: [] }] });
  assert.equal(await client.resolveByIsin(ISIN), null);
});

// ── reconciler.js ───────────────────────────────────────────────────────────

const ENV_KEYS = [
  'ORDERS_STATE_PATH', 'ORDERS_TABLE', 'REPORT_PDF_BUCKET', 'FRESH_IMPORT_ENABLED',
  'RECONCILER_POLL_WINDOW_MS', 'ENGINE_FID_BY_TICKER', 'GAP_FILL_ENABLED',
  'GAP_FILL_MAX_WAIT_MS', 'GAP_FILL_RESEND_MS', 'GAP_FILL_SETTLE_MS', 'GAP_FILL_POLL_DELAY_MS',
  'RECONCILER_POLL_DELAY_MS', 'CREATE_MAX_WAIT_MS', 'CREATE_SAVE_WAIT_MS', 'GAP_FILL_MAX_ROUNDS',
];

function fakeCollector(states, { created = { ticker: '7203.T', name: 'Toyota Motor Corporation' } } = {}) {
  const requests = [];
  const checks = [];
  return {
    requests,
    checks,
    created,
    isConfigured: () => true,
    async resolveCompany() { throw new Error('a new company is never looked up by ticker'); },
    async resolveByIsin() { return this.created; },
    async modelFingerprint() { return null; },
    async requestGapFill(entry) {
      requests.push(entry);
      return new Date(Date.now() - 1000).toISOString();
    },
    async checkGapFill(isin, requestedAt) {
      checks.push({ isin, requestedAt });
      return states[Math.min(checks.length - 1, states.length - 1)];
    },
  };
}

function load(t, collector, env = {}) {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconciler-newco-test-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    for (const id of [RECONCILER_ID, ORDERS_ID, ENGINE_ID, EMAIL_ID, PDF_STORE_ID, COLLECTOR_ID, FMP_ID, HOLD_ID]) {
      delete require.cache[id];
    }
  });
  delete require.cache[RECONCILER_ID];
  delete require.cache[ORDERS_ID];
  process.env.ORDERS_STATE_PATH = path.join(dir, 'orders.json');
  delete process.env.ORDERS_TABLE;
  delete process.env.ENGINE_FID_BY_TICKER;
  process.env.REPORT_PDF_BUCKET = 'test-bucket';
  process.env.FRESH_IMPORT_ENABLED = 'false';
  process.env.RECONCILER_POLL_WINDOW_MS = '0';
  process.env.GAP_FILL_ENABLED = 'true';
  process.env.GAP_FILL_SETTLE_MS = '0';
  process.env.GAP_FILL_RESEND_MS = String(10 * 60 * 1000);
  process.env.GAP_FILL_MAX_WAIT_MS = String(20 * 60 * 1000);
  Object.assign(process.env, env);

  const submitted = [];
  const engine = {
    async submitJob(args) { submitted.push(args); return { jobId: `job_${submitted.length}` }; },
    async getJob(jobId) { return { jobId, status: 'DONE', s3Url: 'https://s3.example/report.pdf' }; },
    async downloadPdf() { return Buffer.from('%PDF-1.7'); },
  };
  const sent = [];
  const errors = [];
  const email = {
    async reportError(subject, err, ctx) { errors.push({ subject, message: err.message, ctx }); },
    async sendGenerationFailedEmail(to, meta) { sent.push({ kind: 'failed', to, meta }); },
    async sendAdminNotification(meta) { sent.push({ kind: 'admin-failed', meta }); },
    async sendReportEmail(to, meta) { sent.push({ kind: 'delivered', to, meta }); },
    async sendAdminDeliveryNotice() {},
  };
  const pdfStore = {
    async putPdfIfAbsent() { return true; },
    async putPdf() {},
    async writeSidecar() {},
  };
  const holds = [];
  const hold = {
    async capture(id) { holds.push(['capture', id]); return 'captured'; },
    async release(id) { holds.push(['release', id]); return 'released'; },
  };
  const inject = (id, exports) => { require.cache[id] = { id, filename: id, loaded: true, exports }; };
  inject(ENGINE_ID, engine);
  inject(EMAIL_ID, email);
  inject(PDF_STORE_ID, pdfStore);
  inject(COLLECTOR_ID, collector);
  inject(FMP_ID, { async fmpImport() { throw new Error('no FMP import'); } });
  inject(HOLD_ID, hold);
  return { reconciler: require(RECONCILER_ID), submitted, sent, errors, holds };
}

async function newCompanyOrder(id, extra = {}) {
  return require(ORDERS_ID).create({
    id, email: 'buyer@example.com', companyName: 'Toyota Motor Corp.', ticker: '7203.T',
    isin: ISIN, newCompany: true, ...extra,
  });
}
const stored = id => require(ORDERS_ID).get(id);

test('a new company is requested by its ISIN with the listing as a candidate, and renders under Trunk\'s ticker', async (t) => {
  const collector = fakeCollector([{ state: 'imported', detail: '6 documents submitted', groups: [{ id: 'g1', outcome: 'delivered' }] }],
    { created: { ticker: '7203.T', name: 'Toyota Motor Corporation' } });
  const { reconciler, submitted } = load(t, collector);
  await reconciler.advance(await newCompanyOrder('cs_new_1', { ticker: 'TOYOTA.T' }));

  assert.deepEqual(collector.requests, [{ isin: ISIN, name: 'Toyota Motor Corp.', ticker: 'TOYOTA.T' }]);
  assert.deepEqual(submitted, [{ companyCode: '7203.T' }]);
  const order = await stored('cs_new_1');
  assert.equal(order.status, 'RENDERING');
  assert.equal(order.ticker, '7203.T');
  assert.equal(order.requestedTicker, 'TOYOTA.T');
});

test('positions left beyond one group are asked for in another round before rendering', async (t) => {
  const collector = fakeCollector([
    { state: 'imported', detail: 'more positions remain', groups: [{ id: 'g1', outcome: 'delivered' }], more: true },
    { state: 'running', detail: 'planning' },
    { state: 'imported', detail: '2 documents submitted', groups: [{ id: 'g2', outcome: 'delivered' }] },
  ]);
  const { reconciler, submitted } = load(t, collector);
  await reconciler.advance(await newCompanyOrder('cs_new_2'));
  assert.equal(collector.requests.length, 2);
  assert.equal((await stored('cs_new_2')).gapFill.rounds, 2);
  assert.deepEqual(submitted, []);

  await reconciler.advance(await stored('cs_new_2'));
  await reconciler.advance(await stored('cs_new_2'));
  assert.deepEqual(submitted, [{ companyCode: '7203.T' }]);
  assert.deepEqual((await stored('cs_new_2')).gapFill.groups.map(g => g.id), ['g1', 'g2']);
});

test('the rounds are capped', async (t) => {
  const collector = fakeCollector([{ state: 'imported', detail: 'more', groups: [], more: true }]);
  const { reconciler } = load(t, collector, { GAP_FILL_MAX_ROUNDS: '2' });
  await reconciler.advance(await newCompanyOrder('cs_new_3'));
  assert.equal(collector.requests.length, 2);
});

test('a creation waiting on the identity resolver keeps waiting past the gap-fill limit', async (t) => {
  const collector = fakeCollector([{ state: 'resolving', detail: 'waiting for a verified ticker' }]);
  const { reconciler, submitted } = load(t, collector, { GAP_FILL_MAX_WAIT_MS: '1', CREATE_MAX_WAIT_MS: String(3 * 60 * 60 * 1000) });
  await reconciler.advance(await newCompanyOrder('cs_new_4'));
  await new Promise(resolve => setTimeout(resolve, 5));
  await reconciler.advance(await stored('cs_new_4'));
  const order = await stored('cs_new_4');
  assert.equal(order.status, 'IMPORTING');
  assert.equal(order.gapFillStatus, null);
  assert.equal(order.gapFill.state, 'resolving');
  assert.deepEqual(submitted, []);
});

test('a company the collector refused is never rendered: the order fails and the card hold is released', async (t) => {
  const collector = fakeCollector([{ state: 'unavailable', detail: 'skipped: depositary_isin: request the home share' }], { created: null });
  const { reconciler, submitted, sent, holds } = load(t, collector);
  await reconciler.advance(await newCompanyOrder('cs_new_5', { captureOnDelivery: true, paymentIntentId: 'pi_123' }));

  assert.deepEqual(submitted, []);
  const order = await stored('cs_new_5');
  assert.equal(order.status, 'FAILED');
  assert.match(order.error, /not created in Wisdom from ISIN JP3633400001.*depositary_isin/);
  assert.deepEqual(holds, [['release', 'pi_123']]);
  assert.equal(order.paymentHold, 'released');
  const failed = sent.find(m => m.kind === 'failed');
  assert.equal(failed.meta.notCharged, true);
});

test('a company Trunk is still saving after the import is waited for, then rendered', async (t) => {
  const collector = fakeCollector([{ state: 'imported', detail: '8 documents submitted', groups: [{ id: 'g1', outcome: 'delivered' }] }], { created: null });
  const { reconciler, submitted, sent } = load(t, collector);
  await reconciler.advance(await newCompanyOrder('cs_new_8'));
  let order = await stored('cs_new_8');
  assert.equal(order.status, 'IMPORTING');
  assert.equal(order.gapFillStatus, 'IMPORTED');
  assert.equal(order.attempts || 0, 0);
  assert.deepEqual(submitted, []);
  assert.deepEqual(sent, []);

  collector.created = { ticker: '7203.T', name: 'Toyota Motor Corporation' };
  await reconciler.advance(order);
  order = await stored('cs_new_8');
  assert.equal(order.status, 'RENDERING');
  assert.deepEqual(submitted, [{ companyCode: '7203.T' }]);
  assert.equal(collector.requests.length, 1);
});

test('a company that never appears after the import fails once the wait is over', async (t) => {
  const collector = fakeCollector([{ state: 'imported', detail: '8 documents submitted', groups: [] }], { created: null });
  const { reconciler, submitted } = load(t, collector, { CREATE_SAVE_WAIT_MS: '0' });
  await reconciler.advance(await newCompanyOrder('cs_new_9'));
  assert.equal((await stored('cs_new_9')).status, 'FAILED');
  assert.deepEqual(submitted, []);
});

test('an order charged at checkout is told nothing about a hold when it fails', async (t) => {
  const collector = fakeCollector([{ state: 'unavailable', detail: 'exhausted' }], { created: null });
  const { reconciler, sent, holds } = load(t, collector);
  await reconciler.advance(await newCompanyOrder('cs_new_6'));
  assert.deepEqual(holds, []);
  assert.equal(sent.find(m => m.kind === 'failed').meta.notCharged, false);
});

test('delivery captures the card hold before the buyer is emailed', async (t) => {
  const collector = fakeCollector([{ state: 'nothing_missing', detail: '' }]);
  const { reconciler, holds, sent } = load(t, collector);
  await reconciler.advance(await newCompanyOrder('cs_new_7', { captureOnDelivery: true, paymentIntentId: 'pi_777' }));
  await reconciler.advance(await stored('cs_new_7'));
  await reconciler.advance(await stored('cs_new_7'));
  const order = await stored('cs_new_7');
  assert.equal(order.status, 'DELIVERED');
  assert.equal(order.paymentHold, 'captured');
  assert.deepEqual(holds, [['capture', 'pi_777']]);
  assert.equal(sent.filter(m => m.kind === 'delivered').length, 1);
});

test('a new company\'s order counts as stuck only after its creation wait', async (t) => {
  const { reconciler } = load(t, fakeCollector([]));
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(line);
  try {
    const now = new Date('2026-12-14T12:00:00Z');
    const hourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    reconciler.emitOrderMetrics([
      { id: 'a', status: 'IMPORTING', createdAt: hourAgo },
      { id: 'b', status: 'IMPORTING', createdAt: hourAgo, newCompany: true },
    ], now);
  } finally {
    console.log = original;
  }
  assert.equal(JSON.parse(lines[0]).OrdersStuck, 1);
});
