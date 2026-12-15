// Pure decision logic. Given a snapshot of the repo, return the next actions.
// The queue keeps no state of its own: everything is read back from GitHub
// (labels, the mq/<pr> branch and its parents, CI runs on that branch).
//
// Snapshot shape:
//   config, now (ms), paused (bool), mainSha
//   prs:   [{ number, title, draft, fromFork, labels, queuedAt, headSha, headTree, behindBy, aheadBy,
//             mergeable (shadow mode only: true, false or null while GitHub works it out),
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
  if (['startup_failure', 'cancelled', 'stale'].includes(conclusion)) return 'infra';
  const failed = jobs.filter((j) => j.conclusion === 'failure');
  const infra = failed.some((j) => {
    const bad = (j.steps ?? []).filter((st) => st.conclusion === 'failure');
    return bad.length === 0 || bad.every((st) => SETUP_STEP.test(st.name));
  });
  return infra ? 'infra' : 'fail';
}

const dequeue = (pr, reason, url) => ({ type: 'dequeue', pr: pr.number, reason, url });

// Shadow mode records what the queue would do instead of merging, removing or pausing.
const FINAL = ['merge', 'dequeue', 'pause'];
const would = (a, pr) => ({ type: 'shadow', pr: a.pr ?? pr, would: a.type, reason: a.reason ?? a.via });

export function decide(s) {
  const { config } = s;
  if (config.mode === 'off') return [{ type: 'idle', reason: 'mode is off' }];
  const shadow = config.mode === 'shadow';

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

  // Remove PRs that cannot land, wherever they are in line. Only for reasons that are
  // certainly the PR's: anything that could be GitHub's fault waits or pauses instead.
  const live = [];
  for (const pr of queue) {
    const reason = blocker(pr, testOf(pr)) ?? (shadow ? shadowBlocker(pr, config) : null);
    if (reason) actions.push(shadow ? would(dequeue(pr, ...reason)) : dequeue(pr, ...reason));
    else live.push(pr);
  }

  // A PR whose own checks are red (a real failure or an outage) keeps its label and
  // waits: it is picked up again once its checks pass, like auto-merge.
  const state = (pr) => checkState(pr, config.requiredChecks).state;
  const ready = live.filter((p) => state(p) !== 'fail');
  for (const p of live) {
    if (state(p) === 'fail' && testOf(p)) actions.push({ type: 'cleanup', pr: p.number });
  }

  // Shadow mode tests each PR once against the main it was built on, and never
  // retests because main moved (people still merge by hand). A finished test is
  // recorded as what the queue would have done, and the queue moves on.
  const at = (t) => (shadow && t ? { ...s, mainSha: t.base } : s);
  let todo = ready;
  if (shadow) {
    todo = [];
    for (const pr of ready) {
      const t = testOf(pr);
      const [step] = t ? nextStep(pr, t, at(t)) : [];
      if (step && FINAL.includes(step.type)) actions.push(would(step, pr.number));
      else todo.push(pr);
    }
  }

  // Once the queue starts testing a PR, it finishes that PR (merge, re-test or
  // remove) before starting another, even if a hotfix arrives meanwhile.
  const inFlight = todo.find((p) => testOf(p));

  for (const pr of inFlight ? [inFlight] : todo) {
    if (state(pr) === 'pending') continue;
    const steps = nextStep(pr, testOf(pr), at(testOf(pr)));
    // Shadow mode always runs a queue test, even where the real queue would merge
    // straight away: proving queue CI works on test branches is the point of it.
    if (shadow && steps[0].type === 'merge') {
      steps[0] = { type: 'build', pr: pr.number, head: pr.headSha, base: s.mainSha, reason: `shadow test; the queue would merge now (${steps[0].via})` };
    }
    actions.push(...steps);
    return actions;
  }

  const reason = !queue.length ? 'queue empty'
    : todo.length ? 'waiting for PR checks'
    : shadow && ready.length ? 'every queued PR has a shadow result'
    : 'every queued PR has failing checks';
  actions.push({ type: 'idle', reason });
  return actions;
}

// Returns [reason, url] when a queued PR cannot land as it stands.
function blocker(pr, test) {
  // Queue CI runs via workflow_dispatch, which can read repo secrets. Fork code must not.
  if (pr.fromFork) return ['the queue only takes PRs from branches in this repository, not forks.'];
  if (test && test.head !== pr.headSha) {
    return ['new commits were pushed while the queue was testing this PR. Add the label again when it is ready.'];
  }
  return null;
}

// Shadow mode can't remove a PR, so it skips ones a build would fail on, instead
// of trying them again on every run.
function shadowBlocker(pr, config) {
  if (pr.aheadBy === 0) return [`its changes are already on ${config.baseBranch}.`];
  if (pr.mergeable === false) return [`it conflicts with ${config.baseBranch}.`];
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

  // No run yet: the dispatch may have been lost. Never the PR's fault, so it is
  // never removed for this. Dispatch again, and pause if CI never starts at all.
  if (!run) {
    const waited = minutes(test.createdAt);
    if (waited <= DISPATCH_GRACE_MINUTES) return [{ type: 'idle', reason: `waiting for queue CI to start for #${n}` }];
    if (waited > config.ciTimeoutMinutes) {
      return [{ type: 'pause', reason: `queue CI for #${n} has not started after ${Math.round(waited)} minutes. Check GitHub Actions, and that ${config.ciWorkflow} can run on ${config.testBranchPrefix}* branches.` }];
    }
    return [{ type: 'dispatch', pr: n, reason: `queue CI had not started after ${Math.round(waited)} minutes` }];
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
    if (verdict) return [dequeue(pr, `queue CI passed but ${verdict}, so nothing was proven. Check the CI workflow and dispatch inputs.`, run.url)];
    return [{ type: 'merge', pr: n, title: pr.title, head: pr.headSha, base: mainSha, expectTree: test.tree, via: 'queue CI passed' }];
  }

  const history = run.history ?? Array(run.attempt).fill('fail');
  const count = (kind) => history.filter((h) => h === kind).length;

  if (history.at(-1) === 'infra') {
    const infra = count('infra');
    if (infra > (config.infraRetries ?? 3)) {
      // Not sure whose fault this is (an outage, or a hung test that looks like a
      // lost runner): stop, don't touch the PR.
      return [{ type: 'pause', reason: `queue CI for #${n} failed ${infra} times for reasons outside the tests (cancelled, timed out, lost runner or a setup step) (${run.url}). #${n} keeps its place. If GitHub Actions is healthy and only #${n} does this, remove its \`queue\` label; then \`/queue resume\`.` }];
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
