# mq-sandbox

A serial merge queue for GitHub, built and tested here before it's adopted in a real repo. It runs as a GitHub Actions workflow with a GitHub App token, with no external service.

**Why:** with "branches must be up to date" on, every merge to main makes every other PR stale. Authors rebase, wait for CI, and race each other to merge. The queue removes that loop and tests what will actually land.

## How it works

1. A PR is approved and its checks are green. Add the `queue` label.
2. The queue takes one PR at a time, oldest first. It tests **the latest main plus the PR** on a temporary `mq/pr-<n>` branch.
3. If that passes, the queue merges the PR through GitHub's normal PR merge. If it fails, the queue removes the label and comments with the run link.

Each queued PR shows a **Merge queue** check with its place in line ("2nd of 3 in line", "Testing with the latest main", "Merged as abc1234").

## What stays the same

| Control | Effect |
|---|---|
| Required CI checks | Still required at merge, and also run on main plus the PR before merging |
| Required approvals | Still required: the App doesn't bypass reviews (not yet tested live, see [Evidence](docs/merge-queue/evidence.md#not-yet-tested)) |
| Signed commits | Squash merges are signed by GitHub and show as Verified |
| Up-to-date branches | Replaced by the combined test, which checks the exact code that lands |
| Releases and deploys | Untouched: the queue only merges PRs into main |

Rule of thumb for failures: **the queue removes a PR only when the PR is certainly at fault.** If GitHub, a runner or CI configuration could be the cause, it re-runs or pauses, and the PR keeps its place.

## More detail

- [How it decides](docs/merge-queue/how-it-works.md): the full order of steps and every failure rule
- [Security](docs/merge-queue/security.md): permissions, the App key, what it can and can't do
- [Operating it](docs/merge-queue/operating.md): status, pause, resume, land-now, settings, files, adoption checklist
- [Evidence](docs/merge-queue/evidence.md): each behaviour linked to a live test in this repo and its unit test

Code is in [`scripts/merge-queue/`](scripts/merge-queue/), and the decision logic in `decide.mjs` is pure and unit-tested. Run the tests with `npm test`.

> This repo also holds sandbox-only workflows (`mq-spike.yml`, `push-check.yml`) and test files from live scenarios. Never copy `mq-spike.yml` into a real repo: it can merge any PR as the App.
