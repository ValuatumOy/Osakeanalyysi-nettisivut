import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// Reports Dot stored from its own production runs (grok-connectors,
// report_cloud/dot_equity_upload.py) name their engine job and its owner under
// `dot`. The engine revises a job only for its owner, so the shop must check and
// revise them as Dot's engine user, not its own. Job rows below are the shape of
// Dot's real Kesko run (pdf-jobs, 10 December 2026).
const require = createRequire(import.meta.url);
function stub(path, exports) {
  const filename = require.resolve(path);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

const DOT_JOB = '01M9G35RTDTR798CG1BN777D6P';
const DOT_USER = 'dot-report-prod-96326cf51e895a8b72957fcb681f';
const jobRow = (jobId, username) => ({
  jobId, status: 'DONE', username, snapshotKey: `artifacts/${jobId}.snapshot.json`,
  templateName: 'osakeanalyysi', params: { companyCode: 'KESKOB.HE' },
});
const reports = [
  { id: 'kesko-10122026', fileName: 'Kesko_10122026.pdf', revisable: true, availability: 'available' },
  { id: 'kesko-old', fileName: 'Kesko_old.pdf', revisable: true, availability: 'available' },
  { id: 'shop', fileName: 'Shop.pdf', revisable: true, availability: 'available' },
];
const sidecars = new Map([
  ['Kesko_10122026.pdf', { dot: { jobId: DOT_JOB, engineUsername: DOT_USER } }],
  // Stored before the owner was recorded: not offered until Dot adds it.
  ['Kesko_old.pdf', { dot: { jobId: DOT_JOB } }],
  ['Shop.pdf', { provenance: { sessionId: 'cs_1', jobId: 'shop-job' } }],
]);
const createdOrders = [];
const realEngineJobs = require('../../server/aws/engine-jobs.js');
stub('../../server/aws/catalog-aws.js', { buildCatalogAws: async () => ({ catalog: { reports: structuredClone(reports) }, sidecars }) });
stub('../../server/aws/engine-jobs.js', {
  getRevisionJobs: async ids => new Map([[DOT_JOB, jobRow(DOT_JOB, DOT_USER)], ['shop-job', jobRow('shop-job', 'osakeanalyysi-site')]]
    .filter(([id]) => ids.includes(id))),
  canRevise: realEngineJobs.canRevise,
  isOrderRevisable: realEngineJobs.isOrderRevisable,
});
stub('../../server/aws/catalog-state-store.js', { recordPurchase: async input => input });
stub('../../server/aws/pdf-store.js', { readSidecar: async fileName => sidecars.get(fileName) });
stub('../../server/aws/orders-store.js', {
  STATUS: { DELIVERED: 'DELIVERED' },
  create: async order => { createdOrders.push(order); },
});
stub('../../server/email.js', { sendAdminAlert: async () => {}, reportError: async () => {} });
delete process.env.SECRETS_SSM_PREFIX;
delete process.env.PDF_ENGINE_USERNAME;
process.env.CATALOG_SYNC_SECRET = 'test-secret';
const { handler } = require('../../server/lambda/api.js');
const { revisionSource } = require('../../server/revision-source.js');

test('the job and its owner: the shop\'s own under provenance, Dot\'s under dot', () => {
  assert.deepEqual(revisionSource(sidecars.get('Shop.pdf')), { jobId: 'shop-job', username: undefined });
  assert.deepEqual(revisionSource(sidecars.get('Kesko_10122026.pdf')), { jobId: DOT_JOB, username: DOT_USER });
  assert.deepEqual(revisionSource({}), { jobId: null, username: undefined });
});

test('a Dot report is offered revisions when its owner is known; the shop\'s still are', async () => {
  const list = JSON.parse((await handler({ routeKey: 'GET /api/reports', headers: {} })).body).reports;
  assert.equal(list.find(r => r.id === 'kesko-10122026').revisable, true);
  assert.equal(list.find(r => r.id === 'kesko-old').revisable, false);
  assert.equal(list.find(r => r.id === 'shop').revisable, true);
  assert.equal(JSON.stringify(list).includes(DOT_USER), false);
});

test('buying revisions on a Dot report seeds an order that revises as Dot\'s engine user', async () => {
  const result = await handler({
    routeKey: 'POST /api/report-purchases', headers: { authorization: 'Bearer test-secret' },
    body: JSON.stringify({ type: 'existing', withRevisions: true, revisionsAllowed: '2', sessionId: 'cs_dot', fileName: 'Kesko_10122026.pdf', reportId: 'kesko-10122026' }),
  });
  assert.equal(result.statusCode, 200);
  const order = createdOrders.at(-1);
  assert.equal(order.jobId, DOT_JOB);
  assert.equal(order.engineUsername, DOT_USER);
  // And the order counts as revisable against the engine's real owner rule.
  assert.equal(realEngineJobs.canRevise(jobRow(DOT_JOB, DOT_USER), order.engineUsername), true);
  assert.equal(realEngineJobs.canRevise(jobRow(DOT_JOB, DOT_USER), undefined), false);
});

test('a shop report\'s order keeps the shop\'s engine user', async () => {
  await handler({
    routeKey: 'POST /api/report-purchases', headers: { authorization: 'Bearer test-secret' },
    body: JSON.stringify({ type: 'existing', withRevisions: true, sessionId: 'cs_shop', fileName: 'Shop.pdf', reportId: 'shop' }),
  });
  assert.equal(createdOrders.at(-1).jobId, 'shop-job');
  assert.equal(createdOrders.at(-1).engineUsername, undefined);
});
