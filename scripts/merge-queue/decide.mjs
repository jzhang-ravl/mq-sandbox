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
//                    run: { id, status, conclusion, attempt, url, createdAt, startedAt } | null } }

const PASSING = new Set(['success', 'neutral', 'skipped']);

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

const dequeue = (pr, reason, url) => ({ type: 'dequeue', pr: pr.number, reason, url });

export function decide(s) {
  const { config } = s;
  if (config.mode === 'off') return [{ type: 'idle', reason: 'mode is off' }];

  const queue = queueOrder(s.prs, config);
  const queued = new Set(queue.map((p) => p.number));
  const actions = Object.values(s.tests)
    .filter((t) => !queued.has(t.pr))
    .map((t) => ({ type: 'cleanup', pr: t.pr }));

  if (s.paused) return [...actions, { type: 'idle', reason: 'paused' }];

  const testOf = (pr) => {
    const t = s.tests[pr.number];
    return t && !t.incomplete ? t : undefined;
  };

  // Remove PRs that cannot land, wherever they are in line.
  const live = [];
  for (const pr of queue) {
    const reason = blocker(pr, testOf(pr), config);
    if (reason) actions.push(dequeue(pr, ...reason));
    else live.push(pr);
  }

  // Once the queue starts testing a PR, it finishes that PR (merge, re-test or
  // remove) before starting another, even if a hotfix arrives meanwhile.
  const inFlight = live.find((p) => testOf(p));

  for (const pr of inFlight ? [inFlight] : live) {
    if (checkState(pr, config.requiredChecks).state === 'pending') continue;
    actions.push(...nextStep(pr, testOf(pr), s));
    return actions;
  }

  actions.push({ type: 'idle', reason: queue.length ? 'waiting for PR checks' : 'queue empty' });
  return actions;
}

// Returns [reason, url] when a queued PR cannot land as it stands.
function blocker(pr, test, config) {
  // Queue CI runs via workflow_dispatch, which can read repo secrets. Fork code must not.
  if (pr.fromFork) return ['the queue only takes PRs from branches in this repository, not forks.'];
  if (test && test.head !== pr.headSha) {
    return ['new commits were pushed while the queue was testing this PR. Add the label again when it is ready.'];
  }
  const checks = checkState(pr, config.requiredChecks);
  if (checks.state === 'fail') return [`the required check "${checks.name}" failed on this PR.`, checks.url];
  return null;
}

function nextStep(pr, test, s) {
  const { config, mainSha, now } = s;
  const n = pr.number;

  if (!test) {
    // Already up to date with main and green: its own CI tested exactly what will land.
    if (pr.behindBy === 0) {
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

  if (!run) {
    return minutes(test.createdAt) > config.ciTimeoutMinutes
      ? [dequeue(pr, `queue CI did not start within ${config.ciTimeoutMinutes} minutes.`)]
      : [{ type: 'idle', reason: `waiting for queue CI to start for #${n}` }];
  }

  if (run.status !== 'completed') {
    return minutes(run.startedAt ?? run.createdAt) > config.ciTimeoutMinutes
      ? [{ type: 'cancel', runId: run.id }, dequeue(pr, `queue CI took longer than ${config.ciTimeoutMinutes} minutes.`, run.url)]
      : [{ type: 'idle', reason: `testing #${n}` }];
  }

  if (run.conclusion === 'success') {
    // A green run is not enough: a run can succeed while skipping every job.
    const names = config.queueChecks ?? config.requiredChecks;
    const verdict = queueRunVerdict(test.checks ?? {}, names);
    if (verdict) return [dequeue(pr, `queue CI passed but ${verdict}, so nothing was proven. Check the CI workflow and dispatch inputs.`, run.url)];
    return [{ type: 'merge', pr: n, title: pr.title, head: pr.headSha, base: mainSha, expectTree: test.tree, via: 'queue CI passed' }];
  }

  if (run.attempt <= config.flakeRetries) {
    return [{ type: 'rerun', pr: n, runId: run.id }];
  }

  const times = run.attempt > 1 ? ` (${run.attempt} attempts)` : '';
  return [dequeue(pr, `queue CI failed on main plus this PR${times}.`, run.url)];
}
