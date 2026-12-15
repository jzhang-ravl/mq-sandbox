// Carries out decide()'s actions. Each returns true when the repo changed in a
// way that means the queue should look again in the same run.
import { isPaused, mainSha, testRef, testMessage } from './snapshot.mjs';
import { setStatusCheck } from './status.mjs';

const ignore = (...statuses) => (e) => {
  if (!statuses.includes(e.status)) throw e;
};

export async function comment(gh, issue, body) {
  await gh.req('POST', `/issues/${issue}/comments`, { body });
}

// Test merges are built here first, so mq/pr-<n> only ever points at a finished build.
const scratchRef = (config, pr) => `${config.testBranchPrefix.replace(/[^/]*$/, '')}build-${pr}`;

export async function deleteTestBranch(gh, config, pr) {
  await gh.req('DELETE', `/git/refs/heads/${testRef(config, pr)}`).catch(ignore(404, 422));
}

export async function removeLabels(gh, config, pr) {
  for (const label of [config.labels.queue, config.labels.hotfix]) {
    await gh.req('DELETE', `/issues/${pr}/labels/${encodeURIComponent(label)}`).catch(ignore(404));
  }
}

// Comment first: if a later call fails, the author has been told and the next run
// finishes the job, rather than a PR silently losing its label.
export async function dequeue(gh, config, pr, reason, url, head) {
  await comment(gh, pr, `Removed from the merge queue: ${reason}${url ? `\n\nRun: ${url}` : ''}`);
  await removeLabels(gh, config, pr);
  await deleteTestBranch(gh, config, pr);
  if (head) await setStatusCheck(gh, config, head, { conclusion: 'neutral', title: 'Removed from the merge queue', summary: reason });
}

// Merge refusals the PR certainly causes. Everything else GitHub says is either
// "not yet" (retried next run) or unknown (the queue pauses, the PR keeps its place).
const PR_REFUSALS = [
  [/approving review|reviews? (is |are )?required|changes requested|code owner/i, 'it needs an approving review (or has changes requested). Add the label again once it is approved.'],
  [/conflict/i, `it conflicts with the base branch. Update your branch, then add the label again.`],
];
const NOT_YET = /base branch was modified|head branch was modified|is expected|in progress|try again|timed out|temporarily|being processed|not mergeable/i;

export async function pause(gh, config, by, reason) {
  await gh.req('POST', '/issues', {
    title: 'Merge queue paused',
    body: `Paused by ${by}: ${reason}\n\nResume once it is safe: run **Merge queue control** with \`resume\` (Actions tab), or close this issue.`,
    labels: [config.labels.paused],
  });
}

// After STUCK_AFTER failed queue runs in a row plus this one, something is wrong that
// re-running won't fix (a permission, a bad config, a bug). Pause with the error,
// rather than failing silently on every run. PRs are not touched.
export const STUCK_AFTER = 3;
export async function pauseIfStuck(gh, config, workflowFile, err, log = console.log) {
  if (config.mode !== 'on' || !workflowFile) return false;
  const { workflow_runs: runs = [] } = await gh.get(`/actions/workflows/${workflowFile}/runs?status=completed&per_page=${STUCK_AFTER}`);
  if (runs.length < STUCK_AFTER || runs.some((r) => r.conclusion !== 'failure')) return false;
  if (await isPaused(gh, config)) return false;
  await pause(gh, config, 'the merge queue',
    `the last ${STUCK_AFTER + 1} queue runs failed with an error. Latest: ${err.message}. Check the merge queue run logs; PRs keep their places.`);
  log(`queue runs keep failing, paused: ${err.message}`);
  return true;
}

export async function dispatchCi(gh, config, ref) {
  const inputs = config.ciDispatchInputs ?? {};
  await gh.req('POST', `/actions/workflows/${config.ciWorkflow}/dispatches`, Object.keys(inputs).length ? { ref, inputs } : { ref });
}

async function setRef(gh, ref, sha) {
  try {
    await gh.req('PATCH', `/git/refs/heads/${ref}`, { sha, force: true });
  } catch (e) {
    if (e.status !== 422) throw e;
    await gh.req('POST', '/git/refs', { ref: `refs/heads/${ref}`, sha });
  }
}

// Builds mq/<pr> = main + PR as a GitHub-made merge commit (parents: main, PR head),
// then starts CI on it. No PR code runs here and the author's branch is untouched.
async function build(gh, config, a, log) {
  const ref = testRef(config, a.pr);
  const scratch = scratchRef(config, a.pr);
  await setRef(gh, scratch, a.base);
  let merge;
  try {
    merge = await gh.req('POST', '/merges', { base: scratch, head: a.head, commit_message: testMessage(config, a.pr, a.base, a.head) });
  } catch (e) {
    if (e.status !== 409) throw e;
    await gh.req('DELETE', `/git/refs/heads/${scratch}`).catch(ignore(404, 422));
    await dequeue(gh, config, a.pr, `it conflicts with ${config.baseBranch}. Update your branch, then add the label again.`, undefined, a.head);
    return true;
  }
  if (!merge) {
    await gh.req('DELETE', `/git/refs/heads/${scratch}`).catch(ignore(404, 422));
    await dequeue(gh, config, a.pr, `its changes are already on ${config.baseBranch}.`, undefined, a.head);
    return true;
  }
  await setRef(gh, ref, merge.sha);
  await gh.req('DELETE', `/git/refs/heads/${scratch}`).catch(ignore(404, 422));
  await dispatchCi(gh, config, ref);
  log(`#${a.pr}: built ${ref} (${a.reason}), CI started`);
  return false;
}

async function merge(gh, config, a, log) {
  if ((await mainSha(gh, config)) !== a.base) {
    log(`#${a.pr}: ${config.baseBranch} moved before merging, looking again`);
    return true;
  }
  let res;
  try {
    const body = { merge_method: 'squash', sha: a.head };
    if (a.title) body.commit_title = `${a.title} (#${a.pr})`;
    res = await gh.req('PUT', `/pulls/${a.pr}/merge`, body);
  } catch (e) {
    if (![405, 409, 422].includes(e.status)) throw e;
    // "Not yet" first: "Base branch was modified. Review and try the merge again." mentions review.
    if (NOT_YET.test(e.message)) {
      log(`#${a.pr}: GitHub refused the merge for now (${e.message}); trying again next run`);
      await setStatusCheck(gh, config, a.head, { title: 'Up next: GitHub refused the merge for now, retrying', summary: e.message });
      return false;
    }
    const known = PR_REFUSALS.find(([re]) => re.test(e.message));
    if (known) {
      await dequeue(gh, config, a.pr, `GitHub refused the merge: ${known[1]}`, undefined, a.head);
      return true;
    }
    await pause(gh, config, 'the merge queue', `GitHub refused the merge of #${a.pr} for a reason the queue does not recognise: ${e.message}. #${a.pr} keeps its place.`);
    log(`#${a.pr}: merge refused (${e.message}), queue paused`);
    return false;
  }
  // Check what landed before tidying up, and pause if it can't be checked: once the PR
  // is closed, no later run would look at it again.
  let landed;
  try {
    landed = await gh.get(`/git/commits/${res.sha}`);
  } catch (e) {
    await pause(gh, config, 'the merge queue', `#${a.pr} merged as ${res.sha}, but the queue could not read it back to check the tree (${e.message}). Check ${config.baseBranch} before resuming.`);
    throw e;
  }
  if (a.expectTree && landed.tree.sha !== a.expectTree) {
    await pause(gh, config, 'the merge queue',
      `the merge of #${a.pr} (${res.sha}) does not match the tree the queue tested. Check ${config.baseBranch} before resuming.`);
    log(`#${a.pr}: merged but tree differs from the tested tree, queue paused`);
    return false;
  }
  await deleteTestBranch(gh, config, a.pr);
  await setStatusCheck(gh, config, a.head, { conclusion: 'success', title: `Merged as ${res.sha.slice(0, 7)}`, summary: `Merged by the queue (${a.via}).` });
  log(`#${a.pr}: merged as ${res.sha} (${a.via})`);
  return true;
}

export async function execute(gh, config, a, log) {
  switch (a.type) {
    case 'idle':
      log(`idle: ${a.reason}`);
      return false;
    case 'cleanup':
      await deleteTestBranch(gh, config, a.pr);
      await gh.req('DELETE', `/git/refs/heads/${scratchRef(config, a.pr)}`).catch(ignore(404, 422));
      log(`#${a.pr}: no longer queued, deleted its test branch`);
      return false;
    case 'dequeue':
      // The PR list can lag a push: confirm the head really moved before removing for it.
      if (a.testHead && (await gh.get(`/pulls/${a.pr}`)).head.sha === a.testHead) {
        log(`#${a.pr}: PR list was behind, its head has not changed; looking again`);
        return false;
      }
      await dequeue(gh, config, a.pr, a.reason, a.url, a.head);
      log(`#${a.pr}: removed from queue: ${a.reason}`);
      return true;
    case 'cancel':
      await gh.req('POST', `/actions/runs/${a.runId}/cancel`).catch(ignore(409));
      return false;
    case 'rerun':
      // A full re-run after an infra failure: a run that never started has no failed jobs to re-run.
      await gh.req('POST', `/actions/runs/${a.runId}/${a.full ? 'rerun' : 'rerun-failed-jobs'}`);
      log(`#${a.pr}: queue CI failed (${a.reason}), ${a.full ? 're-running the whole run' : 're-running failed jobs'}`);
      return false;
    case 'dispatch':
      await dispatchCi(gh, config, testRef(config, a.pr));
      log(`#${a.pr}: ${a.reason}, CI dispatched again`);
      return false;
    case 'pause':
      await pause(gh, config, 'the merge queue', a.reason);
      log(`paused: ${a.reason}`);
      return false;
    case 'build':
      return build(gh, config, a, log);
    case 'merge':
      return merge(gh, config, a, log);
    default:
      throw new Error(`unknown action ${a.type}`);
  }
}
