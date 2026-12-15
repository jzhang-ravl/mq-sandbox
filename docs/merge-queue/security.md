# Security

[Back to README](../../README.md)

**In short:** the queue merges through GitHub's normal PR merge, so branch protection applies to every merge it makes. It only touches main and its own `mq/*` branches. It never creates tags, touches release branches or approves deployments.

## Who can do what

| Action | Access needed |
|---|---|
| Queue a PR (add the `queue` label) | triage |
| See the queue status | write |
| Pause, resume, land-now | maintain (checked on every request) |
| Merge to main outside the queue | admins only (break glass, recorded) |

## Controls

<details>
<summary><b>Branch protection still applies</b></summary>

- **Required checks:** GitHub refuses the App's merge if a required check is failing. This was seen live when GitHub refused a merge of a red PR.
- **Required approvals:** if the repo requires them, they still apply. The App bypasses only "restrict updates" on main, never required reviews, so GitHub refuses its merge of an unapproved PR and the queue removes that PR.
- **Signed commits:** API squash merges are signed by GitHub and show as Verified.
- **Up to date:** this setting is turned off, since GitHub would refuse the queue's merges of PRs that are behind main. The combined test replaces it.

</details>

<details>
<summary><b>Rulesets the queue relies on</b></summary>

- **Main:** only the App can update it. Admins can bypass for break glass.
- **`mq/*`:** only the App can write test branches, so nobody can hand-push a fake "tested" commit.

</details>

<details>
<summary><b>The App and its key</b></summary>

- The private key lives in a GitHub environment that only `main` can use. A branch or PR can't reach it, and changing the queue's behaviour means a reviewed change to main.
- Each workflow's token is scoped to the permissions it needs.
- The queue never checks out or runs PR code with the key. Fork PRs are refused, because queue CI would run them with repo secrets.
- The App needs `actions: write` to start CI, and that permission covers every workflow in the repo. Keep any deploy workflow behind an approval or trigger the App can't provide.
- Rotate the key on a schedule, with a named owner.

</details>

<details>
<summary><b>Overrides are recorded</b></summary>

- **land-now** (maintainers, emergencies) skips only the queue's combined test. Required checks, approvals and signatures still apply. It comments on the PR with who and why, then runs CI on main.
- **Pushes to main from anyone but the App** get a comment on their PR and a CI run on main. If that CI fails, the queue pauses until main is fixed.
- **Pauses** are `queue:paused` issues with a reason. Only the App's issues count, and only `resume` lifts a pause: an issue closed by hand is reopened.

</details>
