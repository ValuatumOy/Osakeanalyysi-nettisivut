// The engine job behind a catalog report, and the engine user that owns it (the
// engine revises or edits a job only for its owner: POST /jobs/{id}/revisions
// and /edits answer 403 to anyone else).
//
// The shop's own deliveries carry `provenance` (server/reconciler.js) and are
// owned by the shop's engine user, so `username` stays undefined and the
// default in server/aws/engine-jobs.js canRevise and server/engine-client.js
// applies. A report Dot stored from its own production run (grok-connectors,
// report_cloud/dot_equity_upload.py) carries `dot` instead: owned by Dot's
// engine user for that run, which the sidecar names.
function revisionSource(sidecar) {
  if (sidecar?.provenance?.jobId) return { jobId: sidecar.provenance.jobId, username: undefined };
  if (sidecar?.dot?.jobId) return { jobId: sidecar.dot.jobId, username: sidecar.dot.engineUsername || undefined };
  return { jobId: null, username: undefined };
}

module.exports = { revisionSource };
