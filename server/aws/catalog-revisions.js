const engineJobs = require('./engine-jobs');

// Dot uploads are not shop deliveries. Never combine one source's job with
// the other's owner, or accept an owner supplied by the checkout client.
function sourceOf(sidecar) {
  const { dot, provenance } = sidecar || {};
  if (dot && provenance?.jobId) return null;
  const { jobId, engineUsername } = dot || provenance || {};
  if (typeof jobId !== 'string' || !jobId) return null;
  if (!dot && !engineUsername) return { jobId };
  if (!dot && !provenance.revisionOf) return null;
  const owner = /^dot-report-(prod|test)-[a-f0-9]{28}$/.exec(engineUsername);
  if (!owner || owner[1] !== (process.env.STAGE || 'prod') || !sidecar.ticker) return null;
  return { jobId, engineUsername };
}

function matches(source, job, sidecar) {
  return engineJobs.canRevise(job, source.engineUsername)
    && (!source.engineUsername || job.params.companyCode === sidecar.ticker);
}

async function checkRevisableReports(reports, sidecars) {
  const sources = reports.map(report => sourceOf(sidecars?.get(report.fileName)));
  let jobs = new Map();
  try {
    jobs = await engineJobs.getRevisionJobs(sources.map(source => source?.jobId));
  } catch (err) {
    console.warn('Could not verify report revisions:', err.message);
  }
  reports.forEach((report, index) => {
    const source = sources[index];
    report.revisable = Boolean(source && matches(source, jobs.get(source.jobId), sidecars.get(report.fileName)));
  });
}

async function purchaseSource(sidecar) {
  const source = sourceOf(sidecar);
  if (!source?.engineUsername) return source;
  const jobs = await engineJobs.getRevisionJobs([source.jobId]);
  const job = jobs.get(source.jobId);
  if (!matches(source, job, sidecar)) return null;
  return { ...source, marketFirst: job.pipeline === 'market-first' };
}

module.exports = { checkRevisableReports, purchaseSource };
