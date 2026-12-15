# mq-sandbox

Sandbox for a serial merge queue that runs as a GitHub Actions workflow with a GitHub App token.

## How it works

- Add the `queue` label to a PR. The queue takes one PR at a time, oldest label first; `queue:hotfix` goes to the front but is still tested.
- A PR is eligible when it is open, not a draft, from a branch in this repo, and its required checks (`requiredChecks` in `.github/merge-queue.json`) are green.
- If the PR is already up to date with main (and at least one required check actually ran), or its own latest CI run tested a merge with the current main (CI's `run-name` records that merge commit), it merges straight away. Otherwise the queue builds `mq/<pr>` (main plus the PR, made through the API, so the author's branch is untouched) and runs CI on it.
- Green: squash-merge as the App, pinned to the tested head, then check that the landed tree matches the tested tree (if not, the queue pauses itself).
- Red because the tests failed: re-run failed jobs once, then remove the label with a comment and the run link. A conflict, new commits pushed during the test (confirmed by re-reading the PR), or a merge GitHub refuses for want of an approving review also removes the label.
- Rule for everything else: the queue removes a PR only when the PR is certainly the cause. When GitHub could be at fault, it waits or pauses and leaves the PR as it is.
  - Red because GitHub or the runner failed (the run never started, was cancelled or timed out, a runner was lost, a setup step such as checkout failed, or it ran past `ciTimeoutMinutes` and was cancelled): re-run the whole run, up to `infraRetries` times, without using the flake retry. After that the queue pauses itself; the PR keeps its place.
  - A run waiting for a runner never times out, and a lost CI dispatch is sent again. In a full outage the queue can't run either, so nothing changes; it carries on at the next event.
  - A PR whose own checks are red keeps its label and is skipped until they pass (like auto-merge), since an outage can turn them red too.
  - A merge refusal that means "not yet" (main or the PR just moved, a check still reporting, GitHub still working out mergeability) is retried on the next run, for up to `refusalMinutes` (default: `ciTimeoutMinutes`); after that, or for a refusal the queue doesn't recognise, it pauses.
  - A green queue run where the required checks didn't report or were all skipped proves nothing: the queue pauses (usually a CI config problem) rather than removing the PR. So does a failed run whose queue checks all passed (some other job failed).
  - A test merge GitHub refuses with anything but a merge conflict (for example a ruleset) pauses the queue.
  - Waits that no event will end (CI dispatched but not started yet, a "not yet" merge refusal) are re-checked by the same run every minute for up to 7 minutes, so the queue doesn't depend on the schedule.
  - If the queue's own runs on main fail 4 times in a row over at least 20 minutes (a missing permission, a bug), it pauses with the error instead of failing silently. It can't catch failures before its script starts (an unreadable config, the token step): watch for failed Merge queue runs.
- GitHub API reads are retried on 429, 5xx and rate-limit 403s. Writes are not; the next run re-reads the state and carries on.
- If main moves during a test, the PR is tested again.
- The queue keeps no state of its own. Each run reads labels, `mq/*` branches and CI runs from GitHub, and takes the next step. Test merges are built on `mq/build-<pr>` and only then moved to `mq/pr-<pr>`, and a test commit counts only if its message names its own parents, so a half-built branch is rebuilt. A hand-pushed commit with the right message would still be tested and trusted, so in a real repo a ruleset should let only the App write `mq/*`.

## Seeing the queue

- Each queued PR gets a **Merge queue** check from the App, next to its CI checks: "2nd of 4 in line", "Waiting for this PR's checks (3rd of 4 in line)", "Testing with the latest main" (links to the queue CI run), "Queue paused". It ends as "Merged as abc1234" or "Removed from the merge queue". It is not a required check, so it never blocks anything.
- Every queue run's summary in the Actions tab lists the whole queue and what happened in that run.
- `gh pr list --label queue` lists what is queued.

## Control

Run **Merge queue control** from the Actions tab, or with `gh workflow run merge-queue-control.yml -f action=<action> ...`:

| Action | Who | What |
|---|---|---|
| `status` | write | Write the queue to the run summary |
| `pause` (with `reason`), `resume` | maintain | Pause or resume. An open `queue:paused` issue is the pause; resume closes it and wakes the queue. |
| `land-now` (with `pr` and `reason`) | maintain | Merge now without a queue test; comments on the PR and runs CI on main |

Every request runs; none is dropped while the queue is busy. Only the App's own pause issues count, and only `resume` lifts a pause: a pause issue closed by hand is reopened. land-now pauses the queue, waits for a running queue run to finish, merges, then resumes, so the two never merge at once.

Any push to main that did not come through the queue App is recorded as a warning on the audit run and a comment on its PR, and gets a CI run on main (`merge-queue-audit.yml`). Add a `Bypass-reason:` trailer to break-glass commits. No issue is opened unless something needs doing: if CI on the current main fails twice after a bypass or `land-now`, the queue pauses itself (it checks on every run, not only when that CI run finishes, and doesn't pause twice for the same run) with a `queue:paused` issue, because every queue test would fail until main is fixed.

The queue also pauses itself if a merged tree differs from the tested tree, if queue CI never starts, or if a test keeps failing for reasons outside the tests (runner lost, cancelled, a setup step). It never removes a PR for those.

## Files

- `.github/merge-queue.json`: settings, always read from main.
  - `mode`: `off`, `dry-run` (logs what it would do, builds nothing) or `on`. Anything else fails the run. The bypass audit and the red-main pause only run in `on`, since merging by hand is normal before then.
  - `requiredChecks`: check names that must pass on the PR head (matched exactly; `skipped` counts as passing).
  - `queueChecks`: check names that must pass on the queue's test run. A green run where every one of them was skipped does not count.
  - `trustPrCi`: set to `false` to always run queue CI, even when the PR's own CI already ran on the current main. Default `true`.
  - `ciDispatchInputs`: inputs sent when dispatching CI on a test branch, so optional modes can't switch tests off.
  - `flakeRetries`, `infraRetries`: re-runs allowed after a test failure, and after a GitHub or runner failure.
  - `testBranchPrefix`: test branches are `<prefix><pr>`, e.g. `mq/pr-12`, so they don't look like `<type>/<issue>` branch names.
- `.github/workflows/merge-queue.yml`: runs the queue on CI completion, PR events (via `merge-queue-trigger.yml`), and every 10 minutes (best effort; GitHub may skip it). The App token is scoped to the permissions the queue uses. It does not use `pull_request_target`.
- `.github/workflows/merge-queue-control.yml`: manual control (see above).
- `.github/workflows/merge-queue-audit.yml`: records pushes to main that bypassed the queue and runs CI on main. Uses the App token, so that CI run wakes the queue when it finishes.
- `.github/workflows/ci.yml`: stub CI with change detection, sharded tests and a `Tests` report job; controls are documented in the file.
- `.github/workflows/promote.yml`, `branch-status.yml`: stand-ins for a deploy pipeline on push to main and for automation that parses branch names.
- `.github/workflows/push-check.yml`, `mq-spike.yml`: one-off checks of App behaviour. Sandbox only: `mq-spike.yml` can merge any PR as the App, so it must never be copied to a real repo.
- `scripts/merge-queue/`: the queue (`decide.mjs` is the pure decision logic). Tests: `npm test`.
