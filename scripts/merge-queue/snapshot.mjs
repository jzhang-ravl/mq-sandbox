// Reads the queue's state from GitHub into the shape decide() expects.
import { classifyAttempt } from './decide.mjs';

export const testRef = (config, pr) => `${config.testBranchPrefix}${pr}`;

export async function mainSha(gh, config) {
  return (await gh.get(`/git/ref/heads/${config.baseBranch}`)).object.sha;
}

// The pause is the newest pause issue made by the App (Merge queue control and the
// queue itself both use the App token), so a label on any other issue does nothing.
// Closed by hand rather than by the App, it still counts: { paused, reopen }.
export async function pauseState(gh, config) {
  const bot = `${config.appSlug}[bot]`;
  const listed = await gh.get(`/issues?state=all&labels=${encodeURIComponent(config.labels.paused)}&sort=created&direction=desc&per_page=20`);
  const latest = listed.find((i) => i.user?.login === bot && !i.pull_request);
  if (!latest) return { paused: false };
  // The issue list can lag a just-closed issue, so confirm directly.
  const fresh = await gh.get(`/issues/${latest.number}`);
  if (fresh.state === 'open') return { paused: true };
  if (fresh.closed_by && fresh.closed_by.login !== bot) return { paused: true, reopen: latest.number };
  return { paused: false };
}

export async function isPaused(gh, config) {
  return (await pauseState(gh, config)).paused;
}

export const queueChecksOf = (config) => config.queueChecks ?? config.requiredChecks;
export const STATUS_CHECK = 'Merge queue';

// The queue's own status check on a PR head (made by the App), if any.
export function ownCheck(runs, config) {
  const mine = runs.filter((r) => r.name === STATUS_CHECK && r.app?.slug === config.appSlug).sort((a, b) => b.id - a.id)[0];
  return mine ? { id: mine.id, status: mine.status, conclusion: mine.conclusion, title: mine.output?.title ?? null, summary: mine.output?.summary ?? null } : null;
}

// Latest check run per name, matched exactly (so "Tests" never matches "Tests Shard 1").
async function latestChecks(gh, sha, names, runs) {
  runs ??= await gh.paginate(`/commits/${sha}/check-runs?per_page=100`, 'check_runs');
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

  const runs = await gh.paginate(`/commits/${p.head.sha}/check-runs?per_page=100`, 'check_runs');
  const checks = await latestChecks(gh, p.head.sha, config.requiredChecks, runs);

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
    statusCheck: ownCheck(runs, config),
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

export function testMessage(config, pr, base, head) {
  return `mq: test #${pr} on ${config.baseBranch}\n\nbase ${base}\nhead ${head}`;
}

function isTestCommit(commit, pr, config) {
  if (commit.parents.length !== 2) return false;
  return commit.message.trimEnd() === testMessage(config, pr, commit.parents[0].sha, commit.parents[1].sha);
}

async function testState(gh, config, ref) {
  const prefix = `refs/heads/${config.testBranchPrefix}`;
  const pr = Number(ref.ref.slice(prefix.length));
  if (!Number.isInteger(pr) || pr <= 0) return null;

  const commit = await gh.get(`/git/commits/${ref.object.sha}`);
  // A queue test commit is the queue's own merge of [main, PR head], and says so in its
  // message. Anything else (a half-built or hand-pushed branch) is rebuilt.
  if (!isTestCommit(commit, pr, config)) return { pr, incomplete: true };

  const branch = encodeURIComponent(testRef(config, pr));
  const { workflow_runs: runs } = await gh.get(
    `/actions/workflows/${config.ciWorkflow}/runs?branch=${branch}&event=workflow_dispatch&head_sha=${commit.sha}&per_page=5`,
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

// overrides.paused: set when this same run has just paused the queue.
export async function snapshot(gh, config, now = Date.now(), overrides = {}) {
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

  const pause = overrides.paused === undefined ? await pauseState(gh, config) : { paused: overrides.paused };
  return { config, now, paused: pause.paused, reopenPause: pause.reopen, mainSha: main, prs, tests };
}
