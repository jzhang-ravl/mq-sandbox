# mq-sandbox

Sandbox for a serial merge queue that runs as a GitHub Actions workflow with a GitHub App token.

## How it works

- Add the `queue` label (or comment `/queue`) to a PR. The queue takes one PR at a time, oldest label first; `queue:hotfix` goes to the front but is still tested.
- A PR is eligible when it is open, not a draft, from a branch in this repo, and its required checks (`requiredChecks` in `.github/merge-queue.json`) are green.
- If the PR is already up to date with main, or its own latest CI run tested a merge with the current main (CI's `run-name` records that merge commit), it merges straight away. Otherwise the queue builds `mq/<pr>` (main plus the PR, made through the API, so the author's branch is untouched) and runs CI on it.
- Green: squash-merge as the App, pinned to the tested head, then check that the landed tree matches the tested tree (if not, the queue pauses itself).
- Red because the tests failed: re-run failed jobs once, then remove the label with a comment and the run link. A conflict or new commits pushed during the test also removes the label.
- Rule for everything else: the queue removes a PR only when the PR is certainly the cause. When GitHub could be at fault, it waits or pauses and leaves the PR as it is.
  - Red because GitHub or the runner failed (the run never started, was cancelled, a runner was lost, a setup step such as checkout failed, or it ran past `ciTimeoutMinutes` and was cancelled): re-run the whole run, up to `infraRetries` times, without using the flake retry. After that the queue pauses itself; the PR keeps its place.
  - A run waiting for a runner never times out, and a lost CI dispatch is sent again. In a full outage the queue can't run either, so nothing changes; it carries on at the next event.
  - A PR whose own checks are red keeps its label and is skipped until they pass (like auto-merge), since an outage can turn them red too.
  - A merge refusal that means "not yet" (a check still reporting, a merge in progress) is retried on the next run.
- GitHub API reads are retried on 429 and 5xx. Writes are not; the next run re-reads the state and carries on.
- If main moves during a test, the PR is tested again.
- The queue keeps no state of its own. Each run reads labels, `mq/*` branches and CI runs from GitHub, and takes the next step.

## Commands

| Command | Who | What |
|---|---|---|
| `/queue` | write | Add this PR to the queue |
| `/queue status` | write | Show the queue |
| `/queue pause <reason>`, `/queue resume` | maintain | Pause or resume (an open `queue:paused` issue is the pause) |
| `/queue land-now #<pr> <reason>` | maintain | Merge now without a queue test; comments on the PR and runs CI on main |

Any push to main that did not come through the queue App is recorded as a warning on the audit run and a comment on its PR, and gets a CI run on main (`merge-queue-audit.yml`). Add a `Bypass-reason:` trailer to break-glass commits. No issue is opened unless something needs doing: if CI on main fails twice after a bypass or `land-now`, the queue pauses itself with a `queue:paused` issue, because every queue test would fail until main is fixed.

The queue also pauses itself if a merged tree differs from the tested tree, if queue CI never starts, or if a test keeps failing for reasons outside the tests (runner lost, cancelled, a setup step). It never removes a PR for those.

## Files

- `.github/merge-queue.json`: settings, always read from main.
  - `mode`: one of these (anything else fails the run):
    - `off`: does nothing.
    - `dry-run`: logs what it would do. Builds nothing, runs no CI.
    - `shadow`: for rollout, while people still merge by hand. Builds and tests each queued PR once on an `mq/pr-*` branch, like the real queue, but never merges, removes a label, comments or pauses. It logs what it would have done (`shadow: #12 would merge`) and moves on to the next PR. A test runs to the end even if main moves meanwhile, and a PR whose head changes after its test isn't retested. Costs one extra CI run per queued PR.
    - `on`: the real queue. The bypass audit and the red-main pause only run in this mode, since merging by hand is normal before then.
  - `requiredChecks`: check names that must pass on the PR head (matched exactly; `skipped` counts as passing).
  - `queueChecks`: check names that must pass on the queue's test run. A green run where every one of them was skipped does not count.
  - `trustPrCi`: set to `false` to always run queue CI, even when the PR's own CI already ran on the current main. Default `true`.
  - `ciDispatchInputs`: inputs sent when dispatching CI on a test branch, so optional modes can't switch tests off.
  - `flakeRetries`, `infraRetries`: re-runs allowed after a test failure, and after a GitHub or runner failure.
  - `testBranchPrefix`: test branches are `<prefix><pr>`, e.g. `mq/pr-12`, so they don't look like `<type>/<issue>` branch names.
- `.github/workflows/merge-queue.yml`: runs the queue on CI completion, PR events (via `merge-queue-trigger.yml`), `/queue` comments and every 10 minutes. It does not use `pull_request_target`.
- `.github/workflows/merge-queue-audit.yml`: records pushes to main that bypassed the queue and runs CI on main. Uses the App token, so that CI run wakes the queue when it finishes.
- `.github/workflows/ci.yml`: stub CI with change detection, sharded tests and a `Tests` report job; controls are documented in the file.
- `.github/workflows/promote.yml`, `branch-status.yml`: stand-ins for a deploy pipeline on push to main and for automation that parses branch names.
- `.github/workflows/push-check.yml`, `mq-spike.yml`: one-off checks of App behaviour.
- `scripts/merge-queue/`: the queue (`decide.mjs` is the pure decision logic). Tests: `npm test`.
