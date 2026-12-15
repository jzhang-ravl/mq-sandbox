# How the queue decides

[Back to README](../../README.md)

## The normal path

1. **Eligible:** the PR is open, not a draft, from a branch in this repo (forks are refused), labelled `queue`, and its required checks are green. A PR with red or pending checks keeps its label and is skipped until they pass.
2. **Order:** oldest label first. `queue:hotfix` goes to the front but is still tested, and it never interrupts a test already running.
3. **Test:** the queue merges main and the PR into `mq/pr-<n>` through the API (the author's branch is untouched), then dispatches CI on it.
4. **Merge:** if CI passes, the queue squash-merges the PR, pinned to the head it tested. It then checks that the landed tree matches the tested tree, and pauses if they differ.

**Skipping the test.** A test run isn't needed when the PR's own CI already covers it, so the PR merges straight away when either:
- it's already up to date with main and at least one required check actually ran, or
- its latest CI run tested a merge with the current main (set `trustPrCi: false` to turn this off).

**Re-testing.** If main moves during a test, the PR is tested again on the new main. If the author pushes during a test, the PR is removed.

## When something fails

<details>
<summary><b>The PR is at fault: removed, with a comment</b></summary>

| What happened | Queue behaviour |
|---|---|
| Tests fail on main plus the PR | Re-runs the failed jobs once (to catch flakes), then removes the PR with the run link |
| Conflict with main | Removed |
| New commits pushed during the test | Removed (re-read from GitHub first to confirm) |
| GitHub refuses the merge for want of an approving review | Removed |

</details>

<details>
<summary><b>GitHub or a runner could be at fault: re-run, then pause, and the PR keeps its place</b></summary>

| What happened | Queue behaviour |
|---|---|
| Run cancelled, timed out, runner lost, or a setup step (e.g. checkout) failed | Full re-run, up to `infraRetries` times (default 3), without using the flake retry. Then pauses. |
| CI dispatched but never started | Dispatches again, then pauses |
| Run waiting for a runner | Waits with no time limit |
| Run going past `ciTimeoutMinutes` | Cancelled and re-run as an infra failure |
| GitHub Actions outage | The queue can't run either, so nothing changes. It carries on at the next event. |
| GitHub says "not yet" to a merge (main just moved, a check still reporting) | Retries for up to `refusalMinutes` (default `ciTimeoutMinutes`), then pauses |
| API read fails (429, 5xx, rate limit) | Retried. Writes aren't retried; the next run re-reads the state. |

</details>

<details>
<summary><b>The setup could be at fault: pause</b></summary>

| What happened | Queue behaviour |
|---|---|
| CI passed but the required checks were skipped or missing | Pauses (CI configuration problem) |
| CI failed, but every queue check passed (some other job failed) | Pauses |
| A test merge refused for something other than a conflict (e.g. a ruleset) | Pauses |
| A merge refusal the queue doesn't recognise | Pauses |
| Merged tree differs from the tested tree | Pauses right after the merge |
| CI on main fails twice after a change that skipped the queue | Pauses until main is fixed |
| The queue's own runs fail 4 times in a row over 20+ minutes (bug, missing permission) | Pauses with the error |

The queue can't catch failures that happen before its script starts (an unreadable config, a failing token step). Watch for failed Merge queue runs.

</details>

## How it runs

<details>
<summary><b>Triggers, state and timing</b></summary>

- **Triggers:** CI completion, PR events, control requests, and a 10-minute schedule as a fallback (GitHub may skip scheduled runs).
- **No state of its own.** Each run reads labels, `mq/*` branches and CI runs from GitHub and takes the next step, so a crashed or skipped run loses nothing.
- **Safe test branches.** Test merges are built on `mq/build-<n>` and moved to `mq/pr-<n>` only when complete. A test commit counts only if its message names its exact parents, so a half-built branch is rebuilt.
- **Waiting.** When no event will end a wait (CI dispatched but not started, a "not yet" refusal), the same run re-checks every minute for up to 7 minutes.
- **Throughput:** one PR at a time, about one CI run each. A PR already tested against current main merges in under a minute.

</details>
