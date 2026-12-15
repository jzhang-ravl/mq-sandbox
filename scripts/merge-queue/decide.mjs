// Pure decision logic. Given a snapshot of the repo, return the next actions.
// The queue keeps no state of its own: everything is read back from GitHub
// (labels, the mq/<pr> branch and its parents, CI runs on that branch).
//
// Snapshot shape:
//   config, now (ms), paused (bool), mainSha
//   prs:   [{ number, title, draft, fromFork, labels, queuedAt, headSha, headTree, behindBy,
//             checks: { <name>: { status, conclusion, url } },
//             prCi: { runId, url, base, tree, checks } | null }]   (what the PR's own CI tested)
//   tests: { <pr>: { pr, sha, base, head, tree, createdAt, incomplete, checks,
//                    run: { id, status, conclusion, attempt, url, createdAt, startedAt,
//                           history: ['pass' | 'fail' | 'infra', ...] (failed runs only) } | null } }

const PASSING = new Set(['success', 'neutral', 'skipped']);
const DISPATCH_GRACE_MINUTES = 5;

export function checkState(pr, required) {
  let pending = false;
  for (const name of required) {
    const c = pr.checks[name];
    if (!c || c.status !== 'completed') { pending = true; continue; }
    if (!PASSING.has(c.conclusion)) return { state: 'fail', name, url: c.url };
  }
  return { state: pending ? 'pending' : 'pass' };
}

export function queueOrder(prs, config) {
  const { queue, hotfix } = config.labels;
  return prs
    .filter((p) => !p.draft && (p.labels.includes(queue) || p.labels.includes(hotfix)))
    .map((p) => ({ ...p, hotfix: p.labels.includes(hotfix) }))
    .sort((a, b) => (b.hotfix - a.hotfix) || a.queuedAt.localeCompare(b.queuedAt) || a.number - b.number);
}

// Returns why a successful queue run does not count, or null if it does.
// Every named check must have passed (skipped allowed), and at least one must have run.
export function queueRunVerdict(checks, names) {
  const missing = names.filter((n) => !checks[n] || checks[n].status !== 'completed');
  if (missing.length) return `the check${missing.length > 1 ? 's' : ''} ${missing.map((n) => `"${n}"`).join(', ')} did not report`;
  const failed = names.filter((n) => !PASSING.has(checks[n].conclusion));
  if (failed.length) return `${failed.map((n) => `"${n}"`).join(', ')} did not pass`;
  if (!names.some((n) => checks[n].conclusion === 'success')) return 'every required check was skipped';
  return null;
}

// Setup steps fail when GitHub or the runner does, not when the tests do.
const SETUP_STEP = /^(set up job|initialize containers|complete job)$|actions\/checkout/i;

// Classifies one failed attempt of a CI run. 'infra' means GitHub or the runner
// failed: the run never started, was cancelled, or a job failed without any of
// its own steps failing (a lost runner) or failed while setting up. A job that
// failed inside a real step is 'fail'. Cancelled jobs alone are ignored, because
// a matrix cancels its other shards when one fails for real.
export function classifyAttempt(conclusion, jobs) {
  if (['startup_failure', 'cancelled', 'stale', 'timed_out'].includes(conclusion)) return 'infra';
  // A job past its timeout could be a hung test or a stuck runner: not certainly the PR's fault.
  if (jobs.some((j) => j.conclusion === 'timed_out')) return 'infra';
  const failed = jobs.filter((j) => j.conclusion === 'failure');
  // A failed run with no failed job (only cancelled or timed-out ones) never got to fail a test.
  if (!failed.length) return 'infra';
  const infra = failed.some((j) => {
    const bad = (j.steps ?? []).filter((st) => st.conclusion === 'failure');
    return bad.length === 0 || bad.every((st) => SETUP_STEP.test(st.name));
  });
  return infra ? 'infra' : 'fail';
}

const dequeue = (pr, reason, url, extra = {}) => ({ type: 'dequeue', pr: pr.number, head: pr.headSha, reason, url, ...extra });

export function decide(s) {
  const { config } = s;
  if (config.mode === 'off') return [{ type: 'idle', reason: 'mode is off' }];

  const queue = queueOrder(s.prs, config);
  const queued = new Set(queue.map((p) => p.number));
  const actions = Object.values(s.tests)
    .filter((t) => !queued.has(t.pr))
    .map((t) => ({ type: 'cleanup', pr: t.pr }));

  // Only Merge queue control resumes (it needs maintain); closing the issue by hand needs only triage.
  if (s.reopenPause) actions.push({ type: 'reopen', issue: s.reopenPause });
  if (s.paused) return [...actions, { type: 'idle', reason: 'paused' }];

  const testOf = (pr) => {
    const t = s.tests[pr.number];
    if (!t || t.incomplete) return undefined;
    // Label removed, new commits, label added again: a fresh request, not a push mid-test.
    if (t.head !== pr.headSha && Date.parse(pr.queuedAt) > Date.parse(t.createdAt)) return undefined;
    return t;
  };

  // Remove PRs that cannot land, wherever they are in line. Only for reasons that are
  // certainly the PR's: anything that could be GitHub's fault waits or pauses instead.
  const live = [];
  for (const pr of queue) {
    const reason = blocker(pr, testOf(pr));
    if (reason) actions.push(dequeue(pr, ...reason));
    else live.push(pr);
  }

  // A PR whose own checks are red (a real failure or an outage) keeps its label and
  // waits: it is picked up again once its checks pass, like auto-merge.
  const state = (pr) => checkState(pr, config.requiredChecks).state;
  const ready = live.filter((p) => state(p) !== 'fail');
  for (const p of live) {
    if (state(p) === 'fail' && testOf(p)) actions.push({ type: 'cleanup', pr: p.number });
  }

  // Once the queue starts testing a PR, it finishes that PR (merge, re-test or
  // remove) before starting another, even if a hotfix arrives meanwhile.
  const inFlight = ready.find((p) => testOf(p));

  for (const pr of inFlight ? [inFlight] : ready) {
    if (state(pr) === 'pending') continue;
    actions.push(...nextStep(pr, testOf(pr), s));
    return actions;
  }

  const reason = !queue.length ? 'queue empty' : ready.length ? 'waiting for PR checks' : 'every queued PR has failing checks';
  actions.push({ type: 'idle', reason });
  return actions;
}

// Returns [reason, url] when a queued PR cannot land as it stands.
function blocker(pr, test) {
  // Queue CI runs via workflow_dispatch, which can read repo secrets. Fork code must not.
  if (pr.fromFork) return ['the queue only takes PRs from branches in this repository, not forks.'];
  if (test && test.head !== pr.headSha) {
    // testHead: execute re-reads the PR first, in case the PR list was behind.
    return ['new commits were pushed while the queue was testing this PR. Add the label again when it is ready.', undefined, { testHead: test.head }];
  }
  return null;
}

function nextStep(pr, test, s) {
  const { config, mainSha, now } = s;
  const n = pr.number;

  if (!test) {
    // Already up to date with main and green: its own CI tested exactly what will land.
    // Something must actually have run: a check skipped on every required name proves nothing.
    if (pr.behindBy === 0 && !queueRunVerdict(pr.checks, config.requiredChecks)) {
      return [{ type: 'merge', pr: n, title: pr.title, head: pr.headSha, base: mainSha, expectTree: pr.headTree, via: 'up to date with main' }];
    }
    // Its own CI tested a merge with today's main: that is what will land.
    const ci = pr.prCi;
    if (ci && ci.base === mainSha && !queueRunVerdict(ci.checks, config.queueChecks ?? config.requiredChecks)) {
      return [{ type: 'merge', pr: n, title: pr.title, head: pr.headSha, base: mainSha, expectTree: ci.tree, via: 'PR CI already ran on current main' }];
    }
    return [{ type: 'build', pr: n, head: pr.headSha, base: mainSha, reason: 'test on current main' }];
  }

  if (test.base !== mainSha) {
    return [{ type: 'build', pr: n, head: pr.headSha, base: mainSha, reason: 'main moved during the test' }];
  }

  const run = test.run;
  const minutes = (since) => (now - Date.parse(since)) / 60000;

  // No run yet: the dispatch may have been lost. Never the PR's fault, so it is
  // never removed for this. Dispatch again, and pause if CI never starts at all.
  if (!run) {
    const waited = minutes(test.createdAt);
    if (waited <= DISPATCH_GRACE_MINUTES) return [{ type: 'idle', reason: `waiting for queue CI to start for #${n}`, wake: true }];
    if (waited > config.ciTimeoutMinutes) {
      return [{ type: 'pause', reason: `queue CI for #${n} has not started after ${Math.round(waited)} minutes. Check GitHub Actions, and that ${config.ciWorkflow} can run on ${config.testBranchPrefix}* branches.` }];
    }
    return [{ type: 'dispatch', pr: n, reason: `queue CI had not started after ${Math.round(waited)} minutes`, wake: true }];
  }

  if (run.status !== 'completed') {
    // Queued runs wait for a runner, however long: during an outage that is not the PR's fault.
    if (run.status !== 'in_progress') return [{ type: 'idle', reason: `queue CI for #${n} is waiting for a runner` }];
    if (minutes(run.startedAt ?? run.createdAt) <= config.ciTimeoutMinutes) return [{ type: 'idle', reason: `testing #${n}` }];
    // Too slow: a hung runner looks the same as a hung test, so cancel and let the
    // cancelled run count as an infra failure (re-run, then pause), never remove the PR.
    return [{ type: 'cancel', runId: run.id }, { type: 'idle', reason: `queue CI for #${n} passed ${config.ciTimeoutMinutes} minutes, cancelled to re-run` }];
  }

  if (run.conclusion === 'success') {
    // A green run is not enough: a run can succeed while skipping every job.
    const names = config.queueChecks ?? config.requiredChecks;
    const verdict = queueRunVerdict(test.checks ?? {}, names);
    // Usually CI configuration or a lagging API, not the PR: stop and let someone look.
    if (verdict) return [{ type: 'pause', reason: `queue CI for #${n} passed but ${verdict}, so nothing was proven (${run.url}). Check the CI workflow and \`queueChecks\`; #${n} keeps its place.` }];
    return [{ type: 'merge', pr: n, title: pr.title, head: pr.headSha, base: mainSha, expectTree: test.tree, via: 'queue CI passed' }];
  }

  // The run failed, but every check the queue needs passed: something else in the CI
  // workflow failed (a step that assumes a PR, an optional job). Not the PR's fault.
  const names = config.queueChecks ?? config.requiredChecks;
  if (!queueRunVerdict(test.checks ?? {}, names)) {
    return [{ type: 'pause', reason: `queue CI for #${n} failed (${run.url}), but every queue check passed, so a job outside \`queueChecks\` failed. Fix the CI workflow for ${config.testBranchPrefix}* branches; #${n} keeps its place.` }];
  }

  const history = run.history ?? Array(run.attempt).fill('fail');
  const count = (kind) => history.filter((h) => h === kind).length;

  if (history.at(-1) === 'infra') {
    const infra = count('infra');
    if (infra > (config.infraRetries ?? 3)) {
      // Not sure whose fault this is (an outage, or a hung test that looks like a
      // lost runner): stop, don't touch the PR.
      return [{ type: 'pause', reason: `queue CI for #${n} failed ${infra} times for reasons outside the tests (cancelled, timed out, lost runner or a setup step) (${run.url}). #${n} keeps its place. If GitHub Actions is healthy and only #${n} does this, remove its \`queue\` label; then resume.` }];
    }
    return [{ type: 'rerun', pr: n, runId: run.id, full: true, reason: 'GitHub or the runner failed' }];
  }

  const fails = count('fail');
  if (fails <= config.flakeRetries) {
    return [{ type: 'rerun', pr: n, runId: run.id, reason: 'tests failed, retrying once in case of a flake' }];
  }

  const times = run.attempt > 1 ? ` (${run.attempt} attempts)` : '';
  return [dequeue(pr, `queue CI failed on main plus this PR${times}.`, run.url)];
}
