# Operating the queue

[Back to README](../../README.md)

## Seeing what it's doing

| Question | Where to look |
|---|---|
| Where is my PR? | The **Merge queue** check on the PR. It's never required, so it never blocks anything. |
| What's the whole queue doing? | Run **Merge queue control** with `status`, or `gh pr list --label queue` |
| Why did it do that? | Actions → **Merge queue** run → summary. Each run records the queue and its decision. |
| What exactly was tested? | The `mq/pr-<n>` branch and its CI run. The test commit message names the main and PR commits. |
| Did anything skip the queue? | Comments on the PR, and `queue:paused` issues |

## Control

Run **Merge queue control** from the Actions tab, or `gh workflow run merge-queue-control.yml -f action=<action> ...`

| Action | Access | What it does |
|---|---|---|
| `status` | write | Writes the queue to the run summary |
| `pause` (with `reason`) | maintain | Opens a `queue:paused` issue. Nothing merges until resumed. |
| `resume` | maintain | Closes the pause and wakes the queue |
| `land-now` (with `pr`, `reason`) | maintain | Merges now without a queue test. Pauses the queue, waits for a running test to finish, merges, then resumes, so two merges never happen at once. |

For a break-glass push straight to main, add a `Bypass-reason:` trailer to the commit.

<details>
<summary><b>Settings</b> (<code>.github/merge-queue.json</code>, always read from main)</summary>

| Setting | Meaning |
|---|---|
| `mode` | `off`, `dry-run` (logs what it would do, changes nothing) or `on`. Anything else fails the run. |
| `requiredChecks` | Checks that must pass on the PR before it's eligible. Must match branch protection exactly. |
| `queueChecks` | Checks that must pass on the queue's test run. A run where all of them were skipped doesn't count. |
| `ciWorkflow`, `ciDispatchInputs` | The CI workflow to dispatch, and inputs pinned so optional modes can't switch tests off |
| `trustPrCi` | `false` always runs a queue test, even when the PR's own CI covered current main. Default `true`. |
| `flakeRetries`, `infraRetries` | Re-runs after a test failure (default 1) and after a GitHub or runner failure (default 3) |
| `ciTimeoutMinutes`, `refusalMinutes` | How long a test may run, and how long "not yet" merge refusals are retried |
| `testBranchPrefix` | Test branches are `<prefix><n>`, e.g. `mq/pr-12` |

</details>

<details>
<summary><b>Files</b></summary>

| File | Purpose |
|---|---|
| `.github/workflows/merge-queue.yml` | Runs the queue. Doesn't use `pull_request_target`. |
| `.github/workflows/merge-queue-trigger.yml` | Wakes the queue on PR events |
| `.github/workflows/merge-queue-control.yml` | Status, pause, resume, land-now |
| `.github/workflows/merge-queue-audit.yml` | Records pushes to main that skipped the queue and runs CI on main |
| `scripts/merge-queue/` | The queue. `decide.mjs` holds the pure decision logic; tests are in `test/`. |

Sandbox only, never copy: `mq-spike.yml`, `push-check.yml`. The stub `ci.yml`, `promote.yml` and `branch-status.yml` stand in for a real repo's CI, deploy and branch-name automation.

</details>

<details>
<summary><b>Adopting it in a repo</b></summary>

1. Register a GitHub App, owned by the org and installed on the repo only. Repository permissions (read and write): Contents, Pull requests, Issues, Actions, Checks, Workflows.
2. Create a `merge-queue` environment limited to `main`, holding the App key and client ID.
3. Merge the files above with `mode: off`. Nothing changes yet.
4. Before switching on:
   - Dispatch the real CI on a throwaway `mq/pr-0` branch and confirm every queue check runs.
   - Confirm `requiredChecks` matches branch protection exactly.
   - If reviews are required, confirm the App isn't on their bypass list.
5. Switch day, all at once: set `mode: on`, turn off "require branches to be up to date", and turn on both rulesets.
6. Rollback: pause, land-now a PR setting `mode: off`, turn "up to date" back on, and turn the rulesets off.

</details>
