# mq-sandbox

Sandbox for a serial merge queue that runs as a GitHub Actions workflow with a GitHub App token.

## How it works

- Add the `queue` label (or comment `/queue`) to a PR. The queue takes one PR at a time, oldest label first; `queue:hotfix` goes to the front but is still tested.
- A PR is eligible when it is open, not a draft, from a branch in this repo, and its required checks (`requiredChecks` in `.github/merge-queue.json`) are green.
- If the PR is already up to date with main, it merges straight away. Otherwise the queue builds `mq/<pr>` (main plus the PR, made through the API, so the author's branch is untouched) and runs CI on it.
- Green: squash-merge as the App, pinned to the tested head, then check that the landed tree matches the tested tree (if not, the queue pauses itself).
- Red: re-run failed jobs once, then remove the label with a comment and the run link. A conflict, new commits pushed during the test, or a CI timeout also removes the label.
- If main moves during a test, the PR is tested again.
- The queue keeps no state of its own. Each run reads labels, `mq/*` branches and CI runs from GitHub, and takes the next step.

## Commands

| Command | Who | What |
|---|---|---|
| `/queue` | write | Add this PR to the queue |
| `/queue status` | write | Show the queue |
| `/queue pause <reason>`, `/queue resume` | maintain | Pause or resume (a `queue:paused` issue records it) |
| `/queue land-now #<pr> <reason>` | maintain | Merge now without a queue test; opens a `queue-bypass` issue |

Any push to main that did not come through the queue App opens a `queue-bypass` issue and runs CI on main (`merge-queue-audit.yml`). Add a `Bypass-reason:` trailer to break-glass commits.

## Files

- `.github/merge-queue.json`: settings, always read from main. `mode` is `off`, `dry-run` or `on`.
- `.github/workflows/merge-queue.yml`: runs the queue on CI completion, PR events (via `merge-queue-trigger.yml`), `/queue` comments and every 10 minutes. It does not use `pull_request_target`.
- `.github/workflows/merge-queue-audit.yml`: flags pushes to main that bypassed the queue.
- `.github/workflows/ci.yml`: stub CI; fails only if `.ci/outcome` contains `fail`.
- `.github/workflows/push-check.yml`, `mq-spike.yml`: one-off checks of App behaviour.
- `scripts/merge-queue/`: the queue (`decide.mjs` is the pure decision logic). Tests: `npm test`.
