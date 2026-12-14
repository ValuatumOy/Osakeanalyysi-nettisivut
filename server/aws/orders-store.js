// DynamoDB order ledger — the AWS replacement for server/orders.js.
// Same shape and semantics, but async and safe under concurrent
// writers: the API Lambda only ever creates (conditional put, idempotent on
// the Stripe session id) and the worker only ever updates, so no read-modify-
// write of a shared file can lose a paid order.
//
// Table (AiEquityReportsOrders): PK `orderId` (S). Attributes are the order
// row exactly as orders.js defines it. Pending lookup is a Scan with a status
// filter — the table holds tens of rows.

const { PutCommand, GetCommand, UpdateCommand, ScanCommand } = require('@aws-sdk/lib-dynamodb');
const { dynamo } = require('./clients');

const TABLE = () => {
  const name = process.env.ORDERS_TABLE;
  if (!name) throw new Error('ORDERS_TABLE is not set');
  return name;
};

const STATUS = Object.freeze({
  NEW: 'NEW',
  IMPORTING: 'IMPORTING',
  RENDERING: 'RENDERING',
  DELIVERED: 'DELIVERED',
  REVISING: 'REVISING',
  FAILED: 'FAILED',
});

const PENDING_STATUSES = new Set([STATUS.NEW, STATUS.IMPORTING, STATUS.RENDERING, STATUS.REVISING]);

function nowIso() {
  return new Date().toISOString();
}

function toRow(item) {
  if (!item) return null;
  const { orderId, ...rest } = item;
  return { id: orderId, ...rest };
}

async function scanAll(params = {}) {
  const rows = [];
  let ExclusiveStartKey;
  do {
    const page = await dynamo().send(new ScanCommand({ TableName: TABLE(), ExclusiveStartKey, ...params }));
    for (const item of page.Items || []) rows.push(toRow(item));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return rows;
}

async function list() {
  return scanAll();
}

async function get(id, consistentRead = false) {
  const res = await dynamo().send(new GetCommand({
    TableName: TABLE(), Key: { orderId: id }, ...(consistentRead ? { ConsistentRead: true } : {}),
  }));
  return toRow(res.Item);
}

async function listPending() {
  return scanAll({
    FilterExpression: '#s IN (:new, :importing, :rendering, :revising)',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: {
      ':new': STATUS.NEW,
      ':importing': STATUS.IMPORTING,
      ':rendering': STATUS.RENDERING,
      ':revising': STATUS.REVISING,
    },
  });
}

// Create an order. Idempotent on the Stripe session id: a repeated webhook
// delivery returns the existing row rather than duplicating it.
//
// A fresh order (the default) starts at NEW and the reconciler drives it
// through generation. A ready-report "+ Revisions" purchase instead starts
// directly at DELIVERED, with `jobId`/`pdfFileName` copied from the catalog
// entry it was bought against — there is nothing to generate, only to
// revise later.
async function create(input) {
  if (!input || !input.id) throw new Error('orders.create: id (stripe session id) is required');

  const order = {
    orderId: input.id,
    email: input.email || '',
    companyName: input.companyName || '',
    ticker: String(input.ticker || '').trim().toUpperCase(),
    exchange: input.exchange || '',
    sector: input.sector || '',
    industry: input.industry || '',
    // 'private' keeps the delivered report out of the catalog even when resale
    // is on — membership generations belong to one member, not the shop.
    // Undefined is dropped by the document client, so ordinary orders are
    // stored exactly as before.
    visibility: input.visibility || undefined,
    // The member who owns this generation, for the PDF cover byline on any
    // report they revise. Undefined on shop orders, which stay engine-only.
    analystName: input.analystName || undefined,
    origin: input.origin === 'ready' ? 'ready' : 'fresh',
    // Only a newly generated engine original can have a public baseline.
    publicEngineBase: input.publicEngineBase === true && input.origin !== 'ready'
      && !input.forkedFrom && !input.adminCopy && !input.jobId && !input.reportId,
    // A derived analysis: the genId of the published analysis this one was
    // forked from. The fork revises the parent's engine job but is a separate
    // order, and it deliberately starts with pdfFileName null — the reconciler
    // writes an existing key in place, so inheriting the parent's name would
    // make the forker's first revision overwrite the published report under
    // every reader of it.
    forkedFrom: input.forkedFrom || undefined,
    publicationLocked: typeof input.publicationLocked === 'boolean' ? input.publicationLocked : undefined,
    // An admin's private copy of someone else's report (adminCopyFor in
    // server/lambda/api.js): the admin view revises it in place.
    adminCopy: input.adminCopy || undefined,
    // Which version of the parent the copy started from, and that version's
    // PDF: the page's download until the copy's first delivery.
    forkedFromVersion: input.forkedFromVersion || undefined,
    basePdfFileName: input.basePdfFileName || undefined,
    // Carried from a parent whose job was attached by hand: the engine answers
    // only to the username that job was submitted under.
    engineUsername: input.engineUsername || undefined,
    // Carried from the parent by a fork or admin copy, which start delivered
    // and so never pass through the reconciler that sets these on a delivery.
    // Without them a copy of a market-first report offered the scope choice
    // and the hand editor until its first revision landed.
    marketFirst: input.marketFirst || undefined,
    hasPreview: typeof input.hasPreview === 'boolean' ? input.hasPreview : undefined,
    reportId: input.reportId || null,
    // What Stripe charged, in minor units
    amountTotal: Number.isFinite(input.amountTotal) ? input.amountTotal : null,
    currency: input.currency || null,
    status: input.status || STATUS.NEW,
    jobId: input.jobId || null,
    // The engine job behind version 1. `jobId` moves on with every delivered
    // revision or edit, so this is the only place the original's job survives
    // (needed to edit or revise the original again later). Stamped here for
    // an order that starts delivered, by deliver() for a fresh one.
    originalJobId: input.jobId || null,
    importStatus: null,
    // Gap fill before rendering (reconciler.js advanceGapFill): the outcome
    // (IMPORTED | PARTIAL | NOTHING_MISSING | UNAVAILABLE | TIMEOUT | NO_ISIN | NOT_CONFIGURED)
    // and its working state. Server-side only; never in the order-page payload.
    gapFillStatus: null,
    gapFill: null,
    // A company Wisdom did not have when it was ordered (server/global-search.js):
    // `isin` keys the gap fill that creates it in Trunk, and `ticker` holds the
    // listing the buyer chose until the reconciler replaces it with Trunk's own.
    // Undefined on every other order, which is stored exactly as before.
    isin: input.isin ? String(input.isin).trim().toUpperCase() : undefined,
    newCompany: input.newCompany === true ? true : undefined,
    // Charged only on delivery (Stripe manual capture, NEW_COMPANY_MANUAL_CAPTURE):
    // the reconciler captures the PaymentIntent in deliver() and cancels it in fail().
    captureOnDelivery: input.captureOnDelivery === true ? true : undefined,
    paymentIntentId: input.paymentIntentId || undefined,
    pdfFileName: input.pdfFileName || null,
    // Set once, on first delivery, and never touched again — pdfFileName itself
    // gets overwritten by every later revision, so this is the only place the
    // original PDF's name survives for a re-download link. See reconciler.js deliver().
    originalPdfFileName: null,
    revisionsAllowed: Number(input.revisionsAllowed || 0),
    revisionsUsed: 0,
    // The in-flight revision's engine job id, distinct from `jobId` (the last
    // *delivered* job): a revision that fails must not lose the still-good
    // base to revise from next time.
    revisionJobId: null,
    pendingRevisionComment: null,
    // The comment behind the in-flight revisionJobId, kept until delivery
    // labels the resulting revisionHistory entry (pendingRevisionComment is
    // cleared as soon as it's submitted to the engine).
    activeRevisionComment: null,
    // Delivered revisions, oldest first; v1 (the original delivery) is never
    // appended here — see originalPdfFileName above instead.
    revisionHistory: [],
    revisionError: null,
    // A hand edit in flight, `{ edits, originals, editedBy, fromVersion }`:
    // pendingEdit until the worker has submitted it to the engine, activeEdit
    // from then until delivery labels the resulting revisionHistory entry.
    // Edits are free and unlimited, so they have no allowance; editsUsed only
    // counts them (a forked analysis must add something before it publishes).
    pendingEdit: null,
    activeEdit: null,
    editsUsed: 0,
    deliveredEmailAt: null,
    error: null,
    attempts: 0,
    revisionAttempts: 0, // same, but scoped to the current revision request only
    polls: 0,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };

  try {
    await dynamo().send(new PutCommand({
      TableName: TABLE(),
      Item: order,
      ConditionExpression: 'attribute_not_exists(orderId)',
    }));
    return toRow(order);
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return get(input.id, true);
    throw err;
  }
}

// Claim the right to submit a forecast-revision request: only from DELIVERED,
// and only while the order still has revisions left. A conditional update, so
// a double-click or a second open tab loses the race instead of starting two
// revision jobs. Returns null (not an error) when the claim fails — the
// caller turns that into a 409.
// `valuationOverrides` (optional) is the what-if the customer locked in the
// target-price view; the reconciler submits it with the comment as a
// narrative-scope revision.
async function claimRevision(id, comment, valuationOverrides = null, scope = 'estimates', images = []) {
  try {
    const res = await dynamo().send(new UpdateCommand({
      TableName: TABLE(),
      Key: { orderId: id },
      UpdateExpression: 'SET #s = :revising, pendingRevisionComment = :comment, pendingValuationOverrides = :overrides, '
        + 'pendingRevisionScope = :scope, pendingRevisionImages = :images, revisionError = :null, revisionAttempts = :zero, polls = :zero, updatedAt = :now',
      ConditionExpression: '#s = :delivered AND revisionsUsed < revisionsAllowed AND (attribute_not_exists(publicationLocked) OR publicationLocked = :unlocked)',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: {
        ':revising': STATUS.REVISING,
        ':delivered': STATUS.DELIVERED,
        ':unlocked': false,
        ':comment': comment,
        ':overrides': valuationOverrides,
        ':scope': valuationOverrides ? 'narrative' : scope,
        // Keys of the images sent with the comment (revision-images.js), or null.
        ':images': images.length ? images : null,
        ':null': null,
        ':zero': 0,
        ':now': nowIso(),
      },
      ReturnValues: 'ALL_NEW',
    }));
    return toRow(res.Attributes);
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return null;
    throw err;
  }
}

// Claim the right to apply hand edits: only from DELIVERED. Edits are free
// and unlimited, so unlike claimRevision there is no allowance to check —
// only the status, so two tabs cannot start two edit jobs on the same base.
// Returns null when the claim fails; the caller turns that into a 409.
async function claimEdit(id, edit) {
  try {
    const res = await dynamo().send(new UpdateCommand({
      TableName: TABLE(),
      Key: { orderId: id },
      UpdateExpression: 'SET #s = :revising, pendingEdit = :edit, pendingRevisionComment = :null, '
        + 'revisionError = :null, revisionAttempts = :zero, polls = :zero, updatedAt = :now',
      ConditionExpression: '#s = :delivered AND (attribute_not_exists(publicationLocked) OR publicationLocked = :unlocked)',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: {
        ':revising': STATUS.REVISING,
        ':delivered': STATUS.DELIVERED,
        ':unlocked': false,
        ':edit': edit,
        ':null': null,
        ':zero': 0,
        ':now': nowIso(),
      },
      ReturnValues: 'ALL_NEW',
    }));
    return toRow(res.Attributes);
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return null;
    throw err;
  }
}

// Raise the revision allowance by a paid amount. ADD rather than a read and a
// write, so two purchases landing together both count.
async function addRevisionsAllowed(id, rounds) {
  const n = Math.round(Number(rounds) || 0);
  if (n <= 0) return null;
  const res = await dynamo().send(new UpdateCommand({
    TableName: TABLE(),
    Key: { orderId: id },
    UpdateExpression: 'SET revisionsAllowed = if_not_exists(revisionsAllowed, :zero) + :n',
    ConditionExpression: 'attribute_exists(orderId)',
    ExpressionAttributeValues: { ':zero': 0, ':n': n },
    ReturnValues: 'ALL_NEW',
  }));
  return res.Attributes || null;
}

async function update(id, patch = {}) {
  const names = {};
  const values = { ':updatedAt': nowIso() };
  const sets = ['#updatedAt = :updatedAt'];
  names['#updatedAt'] = 'updatedAt';

  let i = 0;
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'id' || key === 'orderId' || key === 'createdAt' || key === 'updatedAt') continue;
    i += 1;
    names[`#k${i}`] = key;
    values[`:v${i}`] = value === undefined ? null : value;
    sets.push(`#k${i} = :v${i}`);
  }

  try {
    const res = await dynamo().send(new UpdateCommand({
      TableName: TABLE(),
      Key: { orderId: id },
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ConditionExpression: 'attribute_exists(orderId)',
      ReturnValues: 'ALL_NEW',
    }));
    return toRow(res.Attributes);
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') {
      throw new Error(`orders.update: unknown order ${id}`);
    }
    throw err;
  }
}

module.exports = {
  STATUS,
  PENDING_STATUSES,
  create,
  get,
  list,
  listPending,
  update,
  addRevisionsAllowed,
  claimRevision,
  claimEdit,
};
