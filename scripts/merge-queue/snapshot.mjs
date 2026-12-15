// Reads the queue's state from GitHub into the shape decide() expects.
import { classifyAttempt } from './decide.mjs';
import { actionsHealthy } from './status.mjs';

export const testRef = (config, pr) => `${config.testBranchPrefix}${pr}`;

export async function mainSha(gh, config) {
  return (await gh.get(`/git/ref/heads/${config.baseBranch}`)).object.sha;
}

// The issue list can lag a just-closed issue, so confirm each hit directly.
export async function isPaused(gh, config) {
  const listed = await gh.get(`/issues?state=open&labels=${encodeURIComponent(config.labels.paused)}`);
  for (const i of listed) {
    if ((await gh.get(`/issues/${i.number}`)).state === 'open') return true;
  }
  return false;
}

export const queueChecksOf = (config) => config.queueChecks ?? config.requiredChecks;

// Latest check run per name, matched exactly (so "Tests" never matches "Tests Shard 1").
async function latestChecks(gh, sha, names) {
  const runs = await gh.paginate(`/commits/${sha}/check-runs?per_page=100`, 'check_runs');
  const checks = {};
  for (const name of names) {
    const latest = runs.filter((r) => r.name === name).sort((a, b) => b.id - a.id)[0];
    if (latest) checks[name] = { status: latest.status, conclusion: latest.conclusion, url: latest.html_url };
  }
  return checks;
}

async function prState(gh, config, p, main) {
  const labels = [config.labels.queue, config.labels.hotfix];
  const events = await gh.paginate(`/issues/${p.number}/events?per_page=100`);
  const labelled = events.filter((e) => e.event === 'labeled' && labels.includes(e.label?.name));

  const checks = await latestChecks(gh, p.head.sha, config.requiredChecks);

  const compare = await gh.get(`/compare/${main}...${p.head.sha}`);
  const head = await gh.get(`/git/commits/${p.head.sha}`);
  const prCi = compare.behind_by > 0 && config.trustPrCi !== false ? await prCiState(gh, config, p.head.sha) : null;

  return {
    number: p.number,
    title: p.title,
    draft: p.draft,
    fromFork: p.head.repo?.full_name !== p.base.repo.full_name,
    labels: p.labels.map((l) => l.name),
    queuedAt: labelled.at(-1)?.created_at ?? p.created_at,
    headSha: p.head.sha,
    headTree: head.tree.sha,
    behindBy: compare.behind_by,
    checks,
    prCi,
  };
}

// What the PR's own latest CI run tested. On pull_request, CI checks out a merge
// of [main at the time, PR head]; ci.yml puts that commit's sha in the run title.
export async function prCiState(gh, config, headSha) {
  const { workflow_runs: runs = [] } = await gh.get(
    `/actions/workflows/${config.ciWorkflow}/runs?event=pull_request&head_sha=${headSha}&per_page=5`,
  );
  const r = runs[0];
  if (r?.status !== 'completed' || r.conclusion !== 'success') return null;
  const sha = /\(merge ([0-9a-f]{40})\)$/.exec(r.display_title ?? '')?.[1];
  if (!sha) return null;

  let commit;
  try {
    commit = await gh.get(`/git/commits/${sha}`);
  } catch (e) {
    if (e.status === 404 || e.status === 422) return null;
    throw e;
  }
  if (commit.parents.length !== 2 || commit.parents[1].sha !== headSha) return null;

  const jobs = await gh.paginate(`/actions/runs/${r.id}/jobs?per_page=100`, 'jobs');
  const checks = {};
  for (const j of jobs) checks[j.name] = { status: j.status, conclusion: j.conclusion, url: j.html_url };
  return { runId: r.id, url: r.html_url, base: commit.parents[0].sha, tree: commit.tree.sha, checks };
}

// One entry per attempt of a failed run: 'pass', 'fail' (the tests failed) or
// 'infra' (GitHub or the runner failed), so flakes and outages get separate budgets.
async function runHistory(gh, r) {
  const history = [];
  for (let a = 1; a <= r.run_attempt; a++) {
    const attempt = a === r.run_attempt ? r : await gh.get(`/actions/runs/${r.id}/attempts/${a}`);
    if (attempt.conclusion === 'success') {
      history.push('pass');
      continue;
    }
    const jobs = await gh.paginate(`/actions/runs/${r.id}/attempts/${a}/jobs?per_page=100`, 'jobs');
    history.push(classifyAttempt(attempt.conclusion, jobs));
  }
  return history;
}

async function testState(gh, config, ref) {
  const prefix = `refs/heads/${config.testBranchPrefix}`;
  const pr = Number(ref.ref.slice(prefix.length));
  if (!Number.isInteger(pr) || pr <= 0) return null;

  const commit = await gh.get(`/git/commits/${ref.object.sha}`);
  // A queue test commit is a merge of [main, PR head]. Anything else is a half-built branch.
  if (commit.parents.length !== 2) return { pr, incomplete: true };

  const branch = encodeURIComponent(testRef(config, pr));
  const { workflow_runs: runs } = await gh.get(
    `/actions/workflows/${config.ciWorkflow}/runs?branch=${branch}&head_sha=${commit.sha}&per_page=5`,
  );
  const r = runs[0];
  const checks = r?.status === 'completed' ? await latestChecks(gh, commit.sha, queueChecksOf(config)) : {};
  const history = r?.status === 'completed' && r.conclusion !== 'success' ? await runHistory(gh, r) : undefined;
  return {
    checks,
    pr,
    sha: commit.sha,
    base: commit.parents[0].sha,
    head: commit.parents[1].sha,
    tree: commit.tree.sha,
    createdAt: commit.committer.date,
    run: r
      ? {
          id: r.id,
          status: r.status,
          conclusion: r.conclusion,
          attempt: r.run_attempt,
          url: r.html_url,
          createdAt: r.created_at,
          startedAt: r.run_started_at,
          history,
        }
      : null,
  };
}

// overrides.paused: set by a /queue pause|resume handled in this same run.
// health: how to ask whether GitHub Actions is healthy (a stub in tests).
export async function snapshot(gh, config, now = Date.now(), overrides = {}, health = actionsHealthy) {
  const main = await mainSha(gh, config);
  const labels = [config.labels.queue, config.labels.hotfix];
  const pulls = await gh.paginate(`/pulls?state=open&base=${encodeURIComponent(config.baseBranch)}&per_page=100`);
  const queued = pulls.filter((p) => p.labels.some((l) => labels.includes(l.name)));

  const prs = [];
  for (const p of queued) prs.push(await prState(gh, config, p, main));

  const tests = {};
  const refs = await gh.get(`/git/matching-refs/heads/${config.testBranchPrefix}`);
  for (const ref of refs) {
    const t = await testState(gh, config, ref);
    if (t) tests[t.pr] = t;
  }

  // Only asked when a queue run is unfinished or failed, which is when it matters.
  const unsure = Object.values(tests).some((t) => t.run && t.run.conclusion !== 'success');
  const healthy = unsure ? await health() : null;

  return { config, now, paused: overrides.paused ?? (await isPaused(gh, config)), mainSha: main, prs, tests, actionsHealthy: healthy };
}
