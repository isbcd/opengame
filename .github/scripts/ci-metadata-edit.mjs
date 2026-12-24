import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TERMINAL_STATUS = 'completed';

export async function githubApiJson({ apiUrl, endpoint, token, fetchImpl = fetch }) {
  const url = `${apiUrl.replace(/\/$/, '')}/${endpoint.replace(/^\//, '')}`;
  const response = await fetchImpl(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!response.ok) {
    throw new Error(`GitHub API ${endpoint} failed with HTTP ${response.status}`);
  }
  return response.json();
}

function sortNewestFirst(runs) {
  return [...runs].sort((a, b) => Number(b.id) - Number(a.id));
}

function matchesPr(run, prNumber) {
  if (!prNumber) return true;
  const prs = Array.isArray(run.pull_requests) ? run.pull_requests : [];
  // GitHub sometimes omits pull_requests on workflow_runs for fork PRs; keep those if head_sha matches.
  if (prs.length === 0) return true;
  return prs.some(pr => Number(pr.number) === Number(prNumber));
}

export async function fetchRunJobs({ apiUrl, repository, runId, token, fetchImpl = fetch }) {
  const data = await githubApiJson({
    apiUrl,
    endpoint: `repos/${repository}/actions/runs/${runId}/jobs?filter=latest&per_page=100`,
    token,
    fetchImpl,
  });
  return Array.isArray(data.jobs) ? data.jobs : [];
}

/**
 * Locate the most recent real (non-metadata-edit, non-draft) CI workflow run
 * for the exact PR head commit SHA.
 */
export async function findLatestValidationRun({
  apiUrl,
  repository,
  workflowFile = 'ci.yml',
  headSha,
  prNumber,
  currentRunId,
  token,
  fetchImpl = fetch,
}) {
  const data = await githubApiJson({
    apiUrl,
    endpoint: `repos/${repository}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?event=pull_request&head_sha=${encodeURIComponent(headSha)}&per_page=100`,
    token,
    fetchImpl,
  });
  const candidates = sortNewestFirst(
    (Array.isArray(data.workflow_runs) ? data.workflow_runs : []).filter(
      run => Number(run.id) !== Number(currentRunId) && run.head_sha === headSha && matchesPr(run, prNumber),
    ),
  );

  for (const run of candidates) {
    const jobs = await fetchRunJobs({ apiUrl, repository, runId: run.id, token, fetchImpl });
    const policyJob = jobs.find(job => job.name === 'Source policy checks');
    // Skip prior metadata-only or draft-only runs where policy was skipped.
    if (policyJob && policyJob.status === TERMINAL_STATUS && policyJob.conclusion === 'skipped') {
      continue;
    }
    // If the run already completed without ever running policy (e.g. draft scan), skip it.
    if (run.status === TERMINAL_STATUS && !policyJob) {
      continue;
    }
    return { run, jobs };
  }
  return null;
}

export function evaluateCompletedRun(run, jobs) {
  const policyJob = jobs.find(job => job.name === 'Source policy checks');
  const standaloneJob = jobs.find(job => job.name === 'standalone');
  if (!policyJob || policyJob.status !== TERMINAL_STATUS || policyJob.conclusion !== 'success') {
    return {
      ok: false,
      reason: `Prior CI checks run ${run.id} did not pass Source policy checks (status=${policyJob?.status ?? 'missing'}, conclusion=${policyJob?.conclusion ?? 'missing'}).`,
    };
  }
  if (!standaloneJob || standaloneJob.status !== TERMINAL_STATUS || standaloneJob.conclusion !== 'success') {
    return {
      ok: false,
      reason: `Prior CI checks run ${run.id} did not pass standalone (status=${standaloneJob?.status ?? 'missing'}, conclusion=${standaloneJob?.conclusion ?? 'missing'}).`,
    };
  }
  return {
    ok: true,
    reason: `Reused verified CI checks run ${run.id} (attempt ${run.run_attempt ?? 1}) for ${run.head_sha.slice(0, 12)}.`,
  };
}

/**
 * Mirror the outcome of the latest real CI workflow run on a PR metadata-only
 * edit (`edited` without `changes.base`). Fails closed if no real run exists, if
 * the real run failed/cancelled, or if waiting times out.
 */
export async function preservePriorValidationOutcome({
  apiUrl = 'https://api.github.com',
  repository,
  workflowFile = 'ci.yml',
  headSha,
  prNumber,
  currentRunId,
  token,
  pollIntervalMs = 20_000,
  maxWaitMs = 22 * 60 * 1000,
  fetchImpl = fetch,
  sleepImpl = ms => new Promise(resolve => setTimeout(resolve, ms)),
  nowImpl = () => Date.now(),
  log = message => console.log(message),
}) {
  if (!repository || !headSha || !currentRunId || !token) {
    return { ok: false, reason: 'Missing required GitHub metadata to verify prior CI checks run.' };
  }

  const deadline = nowImpl() + maxWaitMs;
  while (true) {
    const found = await findLatestValidationRun({
      apiUrl,
      repository,
      workflowFile,
      headSha,
      prNumber,
      currentRunId,
      token,
      fetchImpl,
    });

    if (!found) {
      return {
        ok: false,
        reason: `No prior CI checks run found for commit ${headSha.slice(0, 12)}; push a commit or re-run checks.`,
      };
    }

    const { run, jobs } = found;
    if (run.status === TERMINAL_STATUS) {
      return evaluateCompletedRun(run, jobs);
    }

    if (nowImpl() >= deadline) {
      return {
        ok: false,
        reason: `Timed out waiting for active CI checks run ${run.id} (status=${run.status}) to complete.`,
      };
    }

    if (prNumber) {
      const pr = await githubApiJson({
        apiUrl,
        endpoint: `repos/${repository}/pulls/${prNumber}`,
        token,
        fetchImpl,
      });
      if (pr.state !== 'open') {
        return { ok: false, reason: `PR #${prNumber} is no longer open (state=${pr.state}).` };
      }
      if (pr.head?.sha && pr.head.sha !== headSha) {
        return {
          ok: false,
          reason: `PR #${prNumber} moved to newer commit ${pr.head.sha.slice(0, 12)} while waiting on run ${run.id}.`,
        };
      }
    }

    log(`Metadata-only PR edit did not restart CI; waiting for active CI checks run ${run.id} (status=${run.status})...`);
    await sleepImpl(pollIntervalMs);
  }
}

export function parseCliArgs(argv) {
  const opts = {
    apiUrl: 'https://api.github.com',
    repository: '',
    headSha: '',
    prNumber: '',
    currentRunId: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--api-url') opts.apiUrl = argv[++i] || opts.apiUrl;
    else if (arg === '--repo') opts.repository = argv[++i] || '';
    else if (arg === '--head-sha') opts.headSha = argv[++i] || '';
    else if (arg === '--pr-number') opts.prNumber = argv[++i] || '';
    else if (arg === '--run-id') opts.currentRunId = argv[++i] || '';
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

export async function runCli(argv = process.argv.slice(2), readToken = () => readFileSync(0, 'utf8').trim()) {
  const opts = parseCliArgs(argv);
  const token = readToken();
  const result = await preservePriorValidationOutcome({
    apiUrl: opts.apiUrl,
    repository: opts.repository,
    headSha: opts.headSha,
    prNumber: opts.prNumber,
    currentRunId: opts.currentRunId,
    token,
  });
  if (result.ok) {
    console.log(result.reason);
    return 0;
  }
  console.error(result.reason);
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runCli();
}
