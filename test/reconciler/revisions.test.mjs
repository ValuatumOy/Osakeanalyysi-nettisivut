import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

// reconciler.js is CommonJS and reads config + picks its storage backends at
// module load time, so each case re-requires it with a fresh env and faked
// collaborators (engine-client, email, aws/pdf-store) injected straight into
// require.cache — same trick test/reaper/reaper.test.mjs uses for env, taken
// one step further so no real network/AWS/SES call can happen from a test.
const require = createRequire(import.meta.url);

const RECONCILER_ID = require.resolve('../../server/reconciler.js');
const ORDERS_ID = require.resolve('../../server/orders.js');
const ENGINE_ID = require.resolve('../../server/engine-client.js');
const EMAIL_ID = require.resolve('../../server/email.js');
const PDF_STORE_ID = require.resolve('../../server/aws/pdf-store.js');

const ENV_KEYS = ['ORDERS_STATE_PATH', 'ORDERS_TABLE', 'REPORT_PDF_BUCKET', 'RECONCILER_MAX_ATTEMPTS', 'RECONCILER_MAX_POLLS'];

function fakePdfStore() {
  const files = new Map();
  const sidecars = new Map();
  return {
    files, sidecars,
    async putPdf(name, buf) { files.set(name, buf); },
    async putPdfIfAbsent(name, buf) {
      if (files.has(name)) return false;
      files.set(name, buf);
      return true;
    },
    async writeSidecar(name, sidecar) { sidecars.set(name, sidecar); },
  };
}

function fakeEngine(overrides = {}) {
  return {
    calls: { submitRevision: [], submitEdit: [], getJob: [], downloadPdf: [], fetchChangeMemo: [] },
    async submitJob() { throw new Error('not used in these tests'); },
    async submitEdit(args) {
      this.calls.submitEdit.push(args);
      return overrides.submitEdit ? overrides.submitEdit(args) : { jobId: 'job_edit1' };
    },
    async submitRevision(args) {
      this.calls.submitRevision.push(args);
      return overrides.submitRevision ? overrides.submitRevision(args) : { jobId: 'job_rev1' };
    },
    async getJob(jobId) {
      this.calls.getJob.push(jobId);
      return overrides.getJob
        ? overrides.getJob(jobId)
        : { jobId, status: 'DONE', s3Url: 'https://s3.example/x.pdf', changesUrl: 'https://s3.example/changes.json', completedAt: '2026-01-01T00:00:00.000Z' };
    },
    async downloadPdf(s3Url) {
      this.calls.downloadPdf.push(s3Url);
      return Buffer.from('PDFDATA');
    },
    async fetchChangeMemo(changesUrl) {
      this.calls.fetchChangeMemo.push(changesUrl);
      if (overrides.fetchChangeMemo) return overrides.fetchChangeMemo(changesUrl);
      return {
        jobId: 'job_rev1', revisionOf: 'job_base', revisionNumber: 2, scope: 'estimates',
        comment: 'assume 8% EBIT margin from 2027',
        headline: { targetPrice: { before: 12.3, after: 14.1, currency: 'EUR' }, rating: { before: 'BUY', after: 'HOLD' } },
        differences: { summary: 'moved the margin assumption', items: [{ area: 'Estimates', what: 'EBIT margin raised' }], unchanged: 'peer set' },
        forecastRevision: {
          baseFid: 1, resultFid: 2, writeup: '## Assumptions\n\n- higher margin',
          wrote: [{ varname: 'ebit', year: 2027, before: 100, after: 108 }],
          dropped: [], recomputed: [],
        },
      };
    },
  };
}

function fakeEmail() {
  return {
    calls: { sendReportEmail: [], sendReportRevisedEmail: [], sendRevisionFailedEmail: [], sendGenerationFailedEmail: [], sendAdminRevisionNotice: [], reportError: [] },
    async sendReportEmail(to, meta) { this.calls.sendReportEmail.push({ to, meta }); },
    async sendReportRevisedEmail(to, meta) { this.calls.sendReportRevisedEmail.push({ to, meta }); },
    async sendRevisionFailedEmail(to, meta) { this.calls.sendRevisionFailedEmail.push({ to, meta }); },
    async sendGenerationFailedEmail(to, meta) { this.calls.sendGenerationFailedEmail.push({ to, meta }); },
    async sendAdminNotification() {},
    async sendAdminDeliveryNotice() {},
    async sendAdminRevisionNotice(meta) { this.calls.sendAdminRevisionNotice.push(meta); },
    async reportError(where, err, details) { this.calls.reportError.push({ where, message: err?.message, details }); return true; },
  };
}

function loadReconciler({ statePath, engine, email, pdfStore, maxAttempts }) {
  delete require.cache[RECONCILER_ID];
  delete require.cache[ORDERS_ID];

  process.env.ORDERS_STATE_PATH = statePath;
  delete process.env.ORDERS_TABLE; // force the local JSON store
  process.env.REPORT_PDF_BUCKET = 'test-bucket'; // force the aws/pdf-store require path
  process.env.RECONCILER_MAX_POLLS = '5';
  if (maxAttempts != null) process.env.RECONCILER_MAX_ATTEMPTS = String(maxAttempts);

  require.cache[ENGINE_ID] = { id: ENGINE_ID, filename: ENGINE_ID, loaded: true, exports: engine };
  require.cache[EMAIL_ID] = { id: EMAIL_ID, filename: EMAIL_ID, loaded: true, exports: email };
  require.cache[PDF_STORE_ID] = { id: PDF_STORE_ID, filename: PDF_STORE_ID, loaded: true, exports: pdfStore };

  return require(RECONCILER_ID);
}

function isolate(t) {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconciler-test-'));
  const statePath = path.join(dir, 'orders.json');
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    delete require.cache[RECONCILER_ID];
    delete require.cache[ORDERS_ID];
    delete require.cache[ENGINE_ID];
    delete require.cache[EMAIL_ID];
    delete require.cache[PDF_STORE_ID];
  });
  return statePath;
}

test('REVISING happy path: submits to the engine, then delivers to a private file, never touching the original', async (t) => {
  const statePath = isolate(t);
  const engine = fakeEngine();
  const email = fakeEmail();
  const pdfStore = fakePdfStore();
  const reconciler = loadReconciler({ statePath, engine, email, pdfStore });
  const orders = require(ORDERS_ID);

  pdfStore.files.set('Base.pdf', Buffer.from('ORIGINAL'));
  orders.create({
    id: 'cs_rev_ok', email: 'buyer@example.com', companyName: 'Nokia', ticker: 'NOKIA.HE',
    status: orders.STATUS.DELIVERED, jobId: 'job_base', pdfFileName: 'Base.pdf', revisionsAllowed: 2,
    analystName: 'Esa Virtanen',
  }, statePath);
  orders.claimRevision('cs_rev_ok', 'assume 8% EBIT margin from 2027', statePath);

  // Tick 1: REVISING with a pending comment -> submits to the engine.
  await reconciler.advance(orders.get('cs_rev_ok', statePath));
  let order = orders.get('cs_rev_ok', statePath);
  assert.equal(order.status, orders.STATUS.REVISING);
  assert.equal(order.revisionJobId, 'job_rev1');
  assert.equal(order.pendingRevisionComment, null);
  assert.equal(engine.calls.submitRevision.length, 1);
  assert.equal(engine.calls.submitRevision[0].parentJobId, 'job_base');
  assert.equal(engine.calls.submitRevision[0].comments, 'assume 8% EBIT margin from 2027');
  // The revised report names the analyst who steered it; a shop order has no
  // name and stays engine-bylined.
  assert.equal(engine.calls.submitRevision[0].analystName, 'Esa Virtanen');
  // The order's email identifies the customer whose own forecast model the
  // revision updates.
  assert.equal(engine.calls.submitRevision[0].endUserEmail, 'buyer@example.com');

  // Tick 2: polls the revision job, which is already DONE -> delivers.
  await reconciler.advance(order);
  order = orders.get('cs_rev_ok', statePath);
  assert.equal(order.status, orders.STATUS.DELIVERED);
  assert.equal(order.revisionsUsed, 1);
  assert.equal(order.jobId, 'job_rev1');
  assert.equal(order.revisionJobId, null);

  // The original catalog/order file must survive untouched.
  assert.equal(pdfStore.files.get('Base.pdf').toString(), 'ORIGINAL');
  assert.notEqual(order.pdfFileName, 'Base.pdf');
  assert.match(order.pdfFileName, /rev-/);
  assert.equal(pdfStore.sidecars.get(order.pdfFileName).hidden, true);

  assert.equal(email.calls.sendReportRevisedEmail.length, 1);
  assert.equal(email.calls.sendReportRevisedEmail[0].to, 'buyer@example.com');

  // The admin hears about a delivered revision, as about a first delivery.
  assert.equal(email.calls.sendAdminRevisionNotice.length, 1);
  const notice = email.calls.sendAdminRevisionNotice[0];
  assert.equal(notice.customerEmail, 'buyer@example.com');
  assert.equal(notice.version, 2);
  assert.equal(notice.revisionsUsed, 1);
  assert.equal(notice.revisionsAllowed, 2);
  assert.equal(notice.comment, 'assume 8% EBIT margin from 2027');
  assert.match(notice.pdfUrl, /rev-/);

  // The change memo is fetched and stored as the first revisionHistory entry.
  assert.equal(engine.calls.fetchChangeMemo.length, 1);
  assert.equal(engine.calls.fetchChangeMemo[0], 'https://s3.example/changes.json');
  assert.equal(order.revisionHistory.length, 1);
  const entry = order.revisionHistory[0];
  assert.equal(entry.version, 2);
  assert.equal(entry.jobId, 'job_rev1');
  assert.equal(entry.comments, 'assume 8% EBIT margin from 2027');
  assert.equal(entry.pdfFileName, order.pdfFileName);
  assert.equal(entry.changes.headline.targetPrice.after, 14.1);
  assert.equal(order.activeRevisionComment, null);

  // A locked what-if travels as a narrative revision with the override map,
  // and is cleared from the row once submitted.
  orders.claimRevision('cs_rev_ok', 'Write the report on my assumptions', { 'robotaxi|bull': { probabilityPct: 40 } }, statePath);
  await reconciler.advance(orders.get('cs_rev_ok', statePath));
  order = orders.get('cs_rev_ok', statePath);
  assert.equal(engine.calls.submitRevision.length, 2);
  assert.equal(engine.calls.submitRevision[1].scope, 'narrative');
  assert.deepEqual(engine.calls.submitRevision[1].valuationOverrides, { 'robotaxi|bull': { probabilityPct: 40 } });
  assert.equal(order.pendingValuationOverrides, null);
  assert.equal(engine.calls.submitRevision[0].scope, 'estimates');
});

test('wording scope reaches the engine and is cleared after submission', async (t) => {
  const statePath = isolate(t);
  const engine = fakeEngine();
  const reconciler = loadReconciler({ statePath, engine, email: fakeEmail(), pdfStore: fakePdfStore() });
  const orders = require(ORDERS_ID);
  orders.create({ id: 'cs_content', status: orders.STATUS.DELIVERED, jobId: 'job_base', revisionsAllowed: 1 }, statePath);
  orders.claimRevision('cs_content', 'Explain the risks more clearly', null, 'content', statePath);
  await reconciler.advance(orders.get('cs_content', statePath));
  assert.equal(engine.calls.submitRevision[0].scope, 'content');
  assert.equal(engine.calls.submitRevision[0].parentJobId, 'job_base');
  assert.equal(orders.get('cs_content', statePath).pendingRevisionScope, null);
});

test('a change memo fetch failure does not block delivery — the entry just has changes: null', async (t) => {
  const statePath = isolate(t);
  const engine = fakeEngine({
    getJob: (jobId) => ({ jobId, status: 'DONE', s3Url: 'https://s3.example/x.pdf', changesUrl: 'https://s3.example/gone.json' }),
    fetchChangeMemo: () => { throw new Error('404: not found'); },
  });
  const email = fakeEmail();
  const pdfStore = fakePdfStore();
  const reconciler = loadReconciler({ statePath, engine, email, pdfStore });
  const orders = require(ORDERS_ID);

  pdfStore.files.set('Base.pdf', Buffer.from('ORIGINAL'));
  orders.create({
    id: 'cs_rev_nomemo', email: 'buyer@example.com', companyName: 'Nokia', ticker: 'NOKIA.HE',
    status: orders.STATUS.DELIVERED, jobId: 'job_base', pdfFileName: 'Base.pdf', revisionsAllowed: 2,
  }, statePath);
  orders.claimRevision('cs_rev_nomemo', 'go faster', statePath);

  await reconciler.advance(orders.get('cs_rev_nomemo', statePath)); // submits
  await reconciler.advance(orders.get('cs_rev_nomemo', statePath)); // polls -> DONE -> delivers

  const order = orders.get('cs_rev_nomemo', statePath);
  assert.equal(order.status, orders.STATUS.DELIVERED);
  assert.equal(order.revisionHistory.length, 1);
  assert.equal(order.revisionHistory[0].changes, null);
  assert.equal(order.revisionHistory[0].comments, 'go faster');
});

test('a hard-failed revision reverts to DELIVERED without consuming the allowance', async (t) => {
  const statePath = isolate(t);
  const engine = fakeEngine({ getJob: (jobId) => ({ jobId, status: 'FAILED', error: 'no valuatum credentials' }) });
  const email = fakeEmail();
  const pdfStore = fakePdfStore();
  const reconciler = loadReconciler({ statePath, engine, email, pdfStore });
  const orders = require(ORDERS_ID);

  orders.create({
    id: 'cs_rev_fail', email: 'buyer@example.com', companyName: 'Nokia', ticker: 'NOKIA.HE',
    status: orders.STATUS.DELIVERED, jobId: 'job_base', pdfFileName: 'Base.pdf', revisionsAllowed: 2,
  }, statePath);
  orders.claimRevision('cs_rev_fail', 'go faster', statePath);

  await reconciler.advance(orders.get('cs_rev_fail', statePath)); // submits
  await reconciler.advance(orders.get('cs_rev_fail', statePath)); // polls -> FAILED

  const order = orders.get('cs_rev_fail', statePath);
  assert.equal(order.status, orders.STATUS.DELIVERED);
  assert.equal(order.jobId, 'job_base'); // untouched — still the good, delivered job
  assert.equal(order.pdfFileName, 'Base.pdf'); // untouched
  assert.equal(order.revisionsUsed, 0); // the failed attempt was free
  assert.equal(order.revisionJobId, null);
  assert.match(order.revisionError, /FAILED/);
  assert.equal(email.calls.sendReportRevisedEmail.length, 0);
});

test('exhausting revisionAttempts gives up without marking the order terminally FAILED', async (t) => {
  const statePath = isolate(t);
  const engine = fakeEngine();
  const email = fakeEmail();
  const pdfStore = fakePdfStore();
  const reconciler = loadReconciler({ statePath, engine, email, pdfStore, maxAttempts: 1 });
  const orders = require(ORDERS_ID);

  orders.create({
    id: 'cs_rev_exhausted', status: orders.STATUS.DELIVERED, jobId: 'job_base',
    pdfFileName: 'Base.pdf', revisionsAllowed: 2,
  }, statePath);
  orders.claimRevision('cs_rev_exhausted', 'try again', statePath);
  orders.update('cs_rev_exhausted', { revisionAttempts: 1 }, statePath); // already at the (test) ceiling

  await reconciler.advance(orders.get('cs_rev_exhausted', statePath));

  const order = orders.get('cs_rev_exhausted', statePath);
  assert.equal(order.status, orders.STATUS.DELIVERED); // not FAILED
  assert.equal(order.jobId, 'job_base');
  assert.equal(engine.calls.submitRevision.length, 0); // gave up before calling the engine again
  assert.match(order.revisionError, /exceeded 1 retry attempts/);
});

test('a delivered order with prior generation attempts is unaffected by revision retry accounting', async (t) => {
  const statePath = isolate(t);
  const engine = fakeEngine();
  const email = fakeEmail();
  const pdfStore = fakePdfStore();
  const reconciler = loadReconciler({ statePath, engine, email, pdfStore, maxAttempts: 1 });
  const orders = require(ORDERS_ID);

  // This order needed a retry during original generation (attempts: 1 already
  // at the ceiling used above) — a later revision must not inherit that budget.
  orders.create({
    id: 'cs_rev_separate_budget', status: orders.STATUS.DELIVERED, jobId: 'job_base',
    pdfFileName: 'Base.pdf', revisionsAllowed: 2,
  }, statePath);
  orders.update('cs_rev_separate_budget', { attempts: 1 }, statePath);
  orders.claimRevision('cs_rev_separate_budget', 'one change please', statePath);

  await reconciler.advance(orders.get('cs_rev_separate_budget', statePath));
  const order = orders.get('cs_rev_separate_budget', statePath);
  assert.equal(order.status, orders.STATUS.REVISING); // proceeded normally
  assert.equal(engine.calls.submitRevision.length, 1);
});

// ── Hand edits ─────────────────────────────────────────────────────────

const EDIT = {
  edits: { 'recommendation/prose/0': 'BUY. Our target is EUR 13.', 'recommendation/prose/4': '' },
  originals: { 'recommendation/prose/0': 'HOLD. Our target is EUR 11.' },
  editedBy: 'Maija Analyst',
  fromVersion: 1,
};

function editJob(jobId) {
  return {
    jobId, status: 'DONE', s3Url: 'https://s3.example/edit.pdf', changesUrl: 'https://s3.example/edit-changes.json',
    completedAt: '2026-02-01T00:00:00.000Z', revisionScope: 'edit', authorship: 'analyst', editedBy: 'Maija Analyst',
    previewUrl: 'https://s3.example/edit.preview.html',
    fit: { shrunk: [{ page: 11, where: 'body', zoom: 0.92, over: 0 }], clipped: [] },
    editWarnings: { unknownPointers: [], overBudget: {}, changedNumbers: { 'recommendation/prose/0': { added: ['13'], retained: false } }, removed: ['recommendation/prose/4'], blanked: [] },
  };
}

test('Dot revisions and edits use the owner pinned at purchase', async t => {
  const statePath = isolate(t);
  const engine = fakeEngine();
  const pdfStore = fakePdfStore();
  const reconciler = loadReconciler({ statePath, engine, email: fakeEmail(), pdfStore });
  const orders = require(ORDERS_ID);
  const owner = 'dot-report-prod-' + 'b'.repeat(28);
  for (const id of ['edit', 'revision']) {
    orders.create({ id, origin: 'ready', ticker: 'KESKOB.HE', status: orders.STATUS.DELIVERED, jobId: 'dot-job',
      engineUsername: owner, pdfFileName: 'Base.pdf', revisionsAllowed: 2 }, statePath);
    if (id === 'edit') orders.claimEdit(id, EDIT, statePath);
    else orders.claimRevision(id, 'review assumptions', statePath);
    await reconciler.advance(orders.get(id, statePath));
    await reconciler.advance(orders.get(id, statePath));
    const delivered = orders.get(id, statePath);
    const sidecar = pdfStore.sidecars.get(delivered.pdfFileName);
    assert.equal(sidecar.hidden, true);
    assert.equal(sidecar.provenance.engineUsername, owner);
    assert.equal(sidecar.provenance.jobId, delivered.jobId);
  }
  for (const call of [engine.calls.submitRevision[0], engine.calls.submitEdit[0]]) {
    assert.equal(call.parentJobId, 'dot-job');
    assert.equal(call.username, owner);
  }
});

test('a hand edit: submitted to the engine edit endpoint, delivered as a version of its own, free of charge and without email', async (t) => {
  const statePath = isolate(t);
  const engine = fakeEngine({ getJob: editJob });
  const email = fakeEmail();
  const pdfStore = fakePdfStore();
  const reconciler = loadReconciler({ statePath, engine, email, pdfStore });
  const orders = require(ORDERS_ID);

  pdfStore.files.set('Base.pdf', Buffer.from('ORIGINAL'));
  orders.create({
    id: 'cs_edit_ok', email: 'buyer@example.com', companyName: 'Nokia', ticker: 'NOKIA.HE',
    status: orders.STATUS.DELIVERED, jobId: 'job_base', pdfFileName: 'Base.pdf', revisionsAllowed: 0,
  }, statePath);
  orders.claimEdit('cs_edit_ok', EDIT, statePath);

  // Tick 1: submits the edits, not a revision.
  await reconciler.advance(orders.get('cs_edit_ok', statePath));
  let order = orders.get('cs_edit_ok', statePath);
  assert.equal(order.status, orders.STATUS.REVISING);
  assert.equal(order.revisionJobId, 'job_edit1');
  assert.equal(order.pendingEdit, null);
  assert.deepEqual(order.activeEdit, EDIT);
  assert.equal(engine.calls.submitRevision.length, 0);
  assert.equal(engine.calls.submitEdit.length, 1);
  assert.deepEqual(engine.calls.submitEdit[0], { parentJobId: 'job_base', edits: EDIT.edits, editedBy: 'Maija Analyst' });

  // Tick 2: delivers.
  await reconciler.advance(order);
  order = orders.get('cs_edit_ok', statePath);
  assert.equal(order.status, orders.STATUS.DELIVERED);
  assert.equal(order.jobId, 'job_edit1');
  assert.equal(order.revisionsUsed, 0); // free
  assert.equal(order.editsUsed, 1);
  assert.equal(order.activeEdit, null);
  assert.equal(order.hasPreview, true);
  assert.equal(pdfStore.files.get('Base.pdf').toString(), 'ORIGINAL');
  assert.match(order.pdfFileName, /edit-/);
  assert.equal(pdfStore.sidecars.get(order.pdfFileName).provenance.editedBy, 'Maija Analyst');
  assert.equal(email.calls.sendReportRevisedEmail.length, 0);
  assert.equal(email.calls.sendAdminRevisionNotice.length, 0); // an edit is not worth an admin email

  const entry = order.revisionHistory[0];
  assert.equal(entry.version, 2);
  assert.equal(entry.kind, 'edit');
  assert.equal(entry.authorship, 'analyst');
  assert.equal(entry.editedBy, 'Maija Analyst');
  assert.equal(entry.editedFrom, 1);
  assert.equal(entry.comments, '');
  assert.deepEqual(entry.edits, [
    { pointer: 'recommendation/prose/0', before: 'HOLD. Our target is EUR 11.', after: 'BUY. Our target is EUR 13.' },
    { pointer: 'recommendation/prose/4', before: null, after: '' },
  ]);
  assert.equal(entry.fit.shrunk[0].page, 11);
  assert.equal(entry.editWarnings.changedNumbers['recommendation/prose/0'].retained, false);
  assert.ok(entry.changes); // the engine's memo is kept alongside
});

test('an AI revision after a hand edit is labelled as keeping it, and an edit with no name uses the analyst on the order', async (t) => {
  const statePath = isolate(t);
  const engine = fakeEngine({
    getJob: (jobId) => (jobId === 'job_edit1'
      ? editJob(jobId)
      : { jobId, status: 'DONE', s3Url: 'https://s3.example/x.pdf', changesUrl: 'https://s3.example/changes.json', authorship: 'mixed', completedAt: '2026-03-01T00:00:00.000Z' }),
  });
  const email = fakeEmail();
  const pdfStore = fakePdfStore();
  const reconciler = loadReconciler({ statePath, engine, email, pdfStore });
  const orders = require(ORDERS_ID);

  orders.create({
    id: 'cs_mixed', email: 'a@example.com', companyName: 'Nokia', ticker: 'NOKIA.HE', analystName: 'Esa Virtanen',
    status: orders.STATUS.DELIVERED, jobId: 'job_base', pdfFileName: 'Base.pdf', revisionsAllowed: 1,
  }, statePath);
  orders.claimEdit('cs_mixed', { ...EDIT, editedBy: '' }, statePath);
  await reconciler.advance(orders.get('cs_mixed', statePath));
  assert.equal(engine.calls.submitEdit[0].editedBy, 'Esa Virtanen');
  await reconciler.advance(orders.get('cs_mixed', statePath));

  orders.claimRevision('cs_mixed', 'more conservative', statePath);
  await reconciler.advance(orders.get('cs_mixed', statePath));
  await reconciler.advance(orders.get('cs_mixed', statePath));

  const order = orders.get('cs_mixed', statePath);
  assert.equal(order.revisionHistory.length, 2);
  assert.equal(order.revisionHistory[0].kind, 'edit');
  assert.equal(order.revisionHistory[1].kind, 'revision');
  assert.equal(order.revisionHistory[1].authorship, 'mixed');
  assert.equal(order.revisionHistory[1].version, 3);
  assert.equal(order.revisionsUsed, 1);
  assert.equal(order.editsUsed, 1);
});

test('an engine 409 on an edit (nothing saved to edit) fails the edit with a plain message and leaves the order usable', async (t) => {
  const statePath = isolate(t);
  const engine = fakeEngine({
    submitEdit: () => { const err = new Error('engine submitEdit 409: no snapshot'); err.status = 409; throw err; },
  });
  const email = fakeEmail();
  const pdfStore = fakePdfStore();
  const reconciler = loadReconciler({ statePath, engine, email, pdfStore });
  const orders = require(ORDERS_ID);

  orders.create({
    id: 'cs_edit_409', email: 'a@example.com', companyName: 'Nokia', ticker: 'NOKIA.HE',
    status: orders.STATUS.DELIVERED, jobId: 'job_base', pdfFileName: 'Base.pdf',
  }, statePath);
  orders.claimEdit('cs_edit_409', EDIT, statePath);
  await reconciler.advance(orders.get('cs_edit_409', statePath));

  const order = orders.get('cs_edit_409', statePath);
  assert.equal(order.status, orders.STATUS.DELIVERED);
  assert.equal(order.jobId, 'job_base');
  assert.equal(order.pendingEdit, null);
  assert.equal(order.activeEdit, null);
  assert.equal(order.editsUsed, 0);
  assert.match(order.revisionError, /before text editing was supported/);
});

test('a fresh delivery records the original job id and whether the engine produced an editable preview', async (t) => {
  const statePath = isolate(t);
  const engine = fakeEngine({
    getJob: (jobId) => ({ jobId, status: 'DONE', s3Url: 'https://s3.example/x.pdf', previewUrl: 'https://s3.example/x.preview.html', completedAt: '2026-01-01T00:00:00.000Z' }),
  });
  const email = fakeEmail();
  const pdfStore = fakePdfStore();
  const reconciler = loadReconciler({ statePath, engine, email, pdfStore });
  const orders = require(ORDERS_ID);

  orders.create({ id: 'cs_fresh', email: 'a@example.com', companyName: 'Nokia', ticker: 'NOKIA.HE', status: orders.STATUS.RENDERING, jobId: 'job_base' }, statePath);
  await reconciler.advance(orders.get('cs_fresh', statePath));

  const order = orders.get('cs_fresh', statePath);
  assert.equal(order.status, orders.STATUS.DELIVERED);
  assert.equal(order.originalJobId, 'job_base');
  assert.equal(order.hasPreview, true);
  assert.match(email.calls.sendReportEmail[0].meta.orderUrl, /session_id=cs_fresh/);
  assert.equal(email.calls.sendReportEmail[0].meta.revisionsAllowed, 0);
});

test('an engine 400 on a revision fails the round at once: no retries, the round kept, the customer emailed', async (t) => {
  const statePath = isolate(t);
  const engine = fakeEngine({
    submitRevision: () => { const err = new Error('engine submitRevision 400: analystName is required'); err.status = 400; throw err; },
  });
  const email = fakeEmail();
  const reconciler = loadReconciler({ statePath, engine, email, pdfStore: fakePdfStore() });
  const orders = require(ORDERS_ID);

  orders.create({
    id: 'cs_rev_400', email: 'buyer@example.com', companyName: 'Nokia', ticker: 'NOKIA.HE',
    status: orders.STATUS.DELIVERED, jobId: 'job_base', pdfFileName: 'Base.pdf', revisionsAllowed: 2,
  }, statePath);
  orders.claimRevision('cs_rev_400', 'merge the two divisions', statePath);
  await reconciler.advance(orders.get('cs_rev_400', statePath));

  const order = orders.get('cs_rev_400', statePath);
  assert.equal(order.status, orders.STATUS.DELIVERED);
  assert.equal(order.jobId, 'job_base');
  assert.equal(order.revisionsUsed, 0);
  assert.equal(order.pendingRevisionComment, null);
  assert.match(order.revisionError, /analystName is required/);
  assert.equal(engine.calls.submitRevision.length, 1);
  assert.equal(email.calls.sendRevisionFailedEmail.length, 1);
});

test('an engine 429 or 5xx on a revision stays a transient error, retried next sweep', async (t) => {
  for (const status of [429, 503]) {
    const statePath = isolate(t);
    const engine = fakeEngine({
      submitRevision: () => { const err = new Error(`engine submitRevision ${status}`); err.status = status; throw err; },
    });
    const reconciler = loadReconciler({ statePath, engine, email: fakeEmail(), pdfStore: fakePdfStore() });
    const orders = require(ORDERS_ID);
    orders.create({ id: 'cs_rev_busy', status: orders.STATUS.DELIVERED, jobId: 'job_base', revisionsAllowed: 1 }, statePath);
    orders.claimRevision('cs_rev_busy', 'go faster', statePath);
    await assert.rejects(reconciler.advance(orders.get('cs_rev_busy', statePath)), new RegExp(String(status)));
    assert.equal(orders.get('cs_rev_busy', statePath).status, orders.STATUS.REVISING);
  }
});

test('a delivery records whether the market-first pipeline wrote the report, for the order page', async (t) => {
  for (const [pipeline, expected] of [['market-first', true], [undefined, false]]) {
    const statePath = isolate(t);
    const engine = fakeEngine({
      getJob: (jobId) => ({ jobId, status: 'DONE', s3Url: 'https://s3.example/x.pdf', pipeline }),
    });
    const reconciler = loadReconciler({ statePath, engine, email: fakeEmail(), pdfStore: fakePdfStore() });
    const orders = require(ORDERS_ID);
    orders.create({ id: 'cs_mf', email: 'a@example.com', companyName: 'Nokia', ticker: 'NOKIA.HE', status: orders.STATUS.RENDERING, jobId: 'job_base' }, statePath);
    await reconciler.advance(orders.get('cs_mf', statePath));
    assert.equal(orders.get('cs_mf', statePath).marketFirst, expected);
  }
});

test('an order without an email revises without endUserEmail, so the engine keeps making a new model', async (t) => {
  const statePath = isolate(t);
  const engine = fakeEngine();
  const email = fakeEmail();
  const pdfStore = fakePdfStore();
  const reconciler = loadReconciler({ statePath, engine, email, pdfStore });
  const orders = require(ORDERS_ID);

  orders.create({
    id: 'cs_rev_noemail', email: '', companyName: 'Nokia', ticker: 'NOKIA.HE',
    status: orders.STATUS.DELIVERED, jobId: 'job_base', pdfFileName: 'Base.pdf', revisionsAllowed: 2,
  }, statePath);
  orders.claimRevision('cs_rev_noemail', 'assume 8% EBIT margin from 2027', statePath);

  await reconciler.advance(orders.get('cs_rev_noemail', statePath));

  assert.equal(engine.calls.submitRevision.length, 1);
  assert.equal(engine.calls.submitRevision[0].endUserEmail, undefined);
});

test('images stored with a revision go to the engine with the comment and are cleared once submitted', async (t) => {
  const statePath = isolate(t);
  const CLIENTS_ID = require.resolve('../../server/aws/clients.js');
  const IMAGES_ID = require.resolve('../../server/revision-images.js');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  delete require.cache[IMAGES_ID];
  require.cache[CLIENTS_ID] = { id: CLIENTS_ID, filename: CLIENTS_ID, loaded: true,
    exports: { s3: () => ({ async send(command) {
      assert.equal(command.input.Key, 'revision-images/cs_img/a.png');
      return { Body: { transformToByteArray: async () => new Uint8Array(png) } };
    } }) } };
  t.after(() => { delete require.cache[CLIENTS_ID]; delete require.cache[IMAGES_ID]; });
  const engine = fakeEngine();
  const reconciler = loadReconciler({ statePath, engine, email: fakeEmail(), pdfStore: fakePdfStore() });
  const orders = require(ORDERS_ID);
  orders.create({ id: 'cs_img', ticker: 'TSLA', status: orders.STATUS.DELIVERED, jobId: 'job_base', pdfFileName: 'Base.pdf', revisionsAllowed: 2 }, statePath);
  orders.claimRevision('cs_img', 'Put this map on the robotaxi page', statePath);
  orders.update('cs_img', { pendingRevisionImages: [{ key: 'revision-images/cs_img/a.png', mimeType: 'image/png' }] }, statePath);

  await reconciler.advance(orders.get('cs_img', statePath));
  assert.deepEqual(engine.calls.submitRevision[0].images, [{ data: png.toString('base64'), mimeType: 'image/png' }]);
  assert.equal(orders.get('cs_img', statePath).pendingRevisionImages, null);
});
