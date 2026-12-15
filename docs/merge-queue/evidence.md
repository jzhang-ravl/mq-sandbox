# Evidence

[Back to README](../../README.md)

Each behaviour is backed by a live run in this repo, a unit test, or both. Unit tests are in [`scripts/merge-queue/test/`](../../scripts/merge-queue/test/) (113 tests, `npm test`). PRs #69 and later ran the current version. Earlier PRs ran an older version: the behaviour was the same, but the comments and controls differed (for example `/queue` comments instead of the control workflow).

## Core path

| Behaviour | Live | Unit test |
|---|---|---|
| Tests main plus the PR, then merges | [#70](https://github.com/jzhang-ravl/mq-sandbox/pull/70), [#71](https://github.com/jzhang-ravl/mq-sandbox/pull/71), [#75](https://github.com/jzhang-ravl/mq-sandbox/pull/75), [#76](https://github.com/jzhang-ravl/mq-sandbox/pull/76) | `green queue CI merges, expecting the tested tree` |
| Re-tests when main moves first | [#77](https://github.com/jzhang-ravl/mq-sandbox/pull/77) | `main moved during the test: test again on new main` |
| Each PR green alone, broken together: removed | [#41](https://github.com/jzhang-ravl/mq-sandbox/pull/41) (after [#40](https://github.com/jzhang-ravl/mq-sandbox/pull/40)), [#22](https://github.com/jzhang-ravl/mq-sandbox/pull/22) | `red again after the re-run: removed with the run link` |
| Skips the test when the PR's CI already covered current main | [#58](https://github.com/jzhang-ravl/mq-sandbox/pull/58) (merged in 34 s), control [#59](https://github.com/jzhang-ravl/mq-sandbox/pull/59) | `PR behind main whose own CI ran on current main merges without a queue run` |
| Hotfix jumps the line, still tested | [#18](https://github.com/jzhang-ravl/mq-sandbox/pull/18), [#43](https://github.com/jzhang-ravl/mq-sandbox/pull/43) | `hotfix jumps the line` |
| Flaky test passes on re-run | [#20](https://github.com/jzhang-ravl/mq-sandbox/pull/20) | `first red run is re-run once` |
| Drafts ignored | [#25](https://github.com/jzhang-ravl/mq-sandbox/pull/25) | `drafts and unlabelled PRs are ignored` |
| Merge queue check shows place and state | [#70](https://github.com/jzhang-ravl/mq-sandbox/pull/70), [#71](https://github.com/jzhang-ravl/mq-sandbox/pull/71), [#77](https://github.com/jzhang-ravl/mq-sandbox/pull/77) | `queueStatus: position, waiting reasons and the PR being worked on` |

## Removals (PR at fault)

| Behaviour | Live | Unit test |
|---|---|---|
| Conflict with main | [#24](https://github.com/jzhang-ravl/mq-sandbox/pull/24) | `build: conflict removes the PR, deletes the branch, explains why, no CI` |
| Author pushes during the test | [#28](https://github.com/jzhang-ravl/mq-sandbox/pull/28) | `author pushes during a test: removed` |
| Red PR checks: label kept, skipped | [#67](https://github.com/jzhang-ravl/mq-sandbox/pull/67) | `PR with a failing required check keeps its label and is skipped; the next one goes` |

## GitHub or setup at fault (re-run or pause, never remove)

| Behaviour | Live | Unit test |
|---|---|---|
| Cancelled run re-run in full | [#61](https://github.com/jzhang-ravl/mq-sandbox/pull/61) | `cancelled run is re-run in full as a GitHub or runner failure` |
| Red main after a bypass pauses the queue | [#62](https://github.com/jzhang-ravl/mq-sandbox/pull/62) + [#63](https://github.com/jzhang-ravl/mq-sandbox/pull/63) → pause [#64](https://github.com/jzhang-ravl/mq-sandbox/issues/64), fixed by [#65](https://github.com/jzhang-ravl/mq-sandbox/pull/65) | `checkMainRun: red CI on main after a bypass pauses the queue once` |
| Repeated infra failures pause, PR keeps its place | not run live | `repeated infra failures: the queue pauses after the budget, the PR keeps its place` |
| Required checks skipped or missing: pause | not run live on this version | `a green queue run that skipped every required job does not merge` |
| "Not yet" merge refusals retried, then pause | not run live | `merge refusal timer survives the status sync between runs` |
| Merged tree differs from tested: pause | not run live (never seen) | `merge: landed tree differs from tested tree, so the queue pauses itself` |
| Queue's own runs keep failing: pause | not run live | `pauseIfStuck: pauses after repeated failed queue runs, only in mode on` |

## Controls and security

| Behaviour | Live | Unit test |
|---|---|---|
| GitHub refuses the App's merge of a red PR | [#56](https://github.com/jzhang-ravl/mq-sandbox/pull/56) (refused with a 405) | `merge: a refusal the PR causes removes it with the reason` |
| Squash merges are Verified with signed commits required | Every queue merge, e.g. `6d485be` (#77) | n/a |
| Pause and resume | pause [#74](https://github.com/jzhang-ravl/mq-sandbox/issues/74), then [#72](https://github.com/jzhang-ravl/mq-sandbox/pull/72) merged after resume | `control: pause opens the pause issue` |
| Pause closed by hand is reopened | [#79](https://github.com/jzhang-ravl/mq-sandbox/issues/79) | `reopen: a pause issue closed by hand is reopened with an explanation` |
| land-now records who and why, runs CI on main | [#73](https://github.com/jzhang-ravl/mq-sandbox/pull/73) | `control: land-now merges without a test, records it on the PR and starts CI on main` |
| land-now waits for a running test, then resumes | [#78](https://github.com/jzhang-ravl/mq-sandbox/pull/78), auto-pause [#80](https://github.com/jzhang-ravl/mq-sandbox/issues/80) | `control: land-now waits for a running queue run, and still resumes if the merge fails` |
| Control needs maintain access | n/a | `control: actions need the right access and a reason` |
| Fork PRs refused | n/a | `fork PRs are refused, because queue CI could read repo secrets` |
| PRs into other branches ignored (e.g. releases) | [#49](https://github.com/jzhang-ravl/mq-sandbox/pull/49), [#50](https://github.com/jzhang-ravl/mq-sandbox/pull/50) (into `prod`) | n/a (the queue only lists PRs into main) |
| Pushes that skip the queue are recorded | earlier version: issues [#1](https://github.com/jzhang-ravl/mq-sandbox/issues/1), [#7](https://github.com/jzhang-ravl/mq-sandbox/issues/7) | `audit: pushes by someone other than the App are recorded on the PR and run CI, no issue` |

## Not yet tested

- **Required approvals.** This repo doesn't require reviews, so GitHub refusing the App's merge of an unapproved PR hasn't been run live. If your repo requires reviews, check it before switching on.
- **Self-wake.** The queue re-checking every minute while it waits has only been unit-tested.
