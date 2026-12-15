// Carries out decide()'s actions. Each returns true when the repo changed in a
// way that means the queue should look again in the same run.
import { mainSha, testRef } from './snapshot.mjs';

const ignore = (...statuses) => (e) => {
  if (!statuses.includes(e.status)) throw e;
};

export async function comment(gh, issue, body) {
  await gh.req('POST', `/issues/${issue}/comments`, { body });
}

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
export async function dequeue(gh, config, pr, reason, url) {
  await comment(gh, pr, `Removed from the merge queue: ${reason}${url ? `\n\nRun: ${url}` : ''}`);
  await removeLabels(gh, config, pr);
  await deleteTestBranch(gh, config, pr);
}

// Merge refusals that say "not yet" rather than "no": checks still reporting, a
// merge already in progress, GitHub busy. The PR is left alone and tried again.
const TRANSIENT_REFUSAL = /is expected|in progress|try again|timed out|temporarily|being processed/i;

export async function pause(gh, config, by, reason) {
  await gh.req('POST', '/issues', {
    title: 'Merge queue paused',
    body: `Paused by ${by}: ${reason}\n\nResume with \`/queue resume\` once it is safe.`,
    labels: [config.labels.paused],
  });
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
  await setRef(gh, ref, a.base);
  let merge;
  try {
    merge = await gh.req('POST', '/merges', {
      base: ref,
      head: a.head,
      commit_message: `mq: test #${a.pr} on ${config.baseBranch}\n\nbase ${a.base}\nhead ${a.head}`,
    });
  } catch (e) {
    if (e.status !== 409) throw e;
    if (config.mode === 'shadow') {
      await deleteTestBranch(gh, config, a.pr);
      log(`shadow: #${a.pr} would be removed: it conflicts with ${config.baseBranch}`);
      return false;
    }
    await dequeue(gh, config, a.pr, `it conflicts with ${config.baseBranch}. Update your branch, then add the label again.`);
    return true;
  }
  if (!merge) {
    if (config.mode === 'shadow') {
      await deleteTestBranch(gh, config, a.pr);
      log(`shadow: #${a.pr} would be removed: its changes are already on ${config.baseBranch}`);
      return false;
    }
    await dequeue(gh, config, a.pr, `its changes are already on ${config.baseBranch}.`);
    return true;
  }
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
    if (TRANSIENT_REFUSAL.test(e.message)) {
      log(`#${a.pr}: GitHub refused the merge for now (${e.message}); trying again next run`);
      return false;
    }
    await dequeue(gh, config, a.pr, `GitHub refused the merge (${e.message}).`);
    return true;
  }
  await deleteTestBranch(gh, config, a.pr);
  const landed = await gh.get(`/git/commits/${res.sha}`);
  if (a.expectTree && landed.tree.sha !== a.expectTree) {
    await pause(gh, config, 'the merge queue',
      `the merge of #${a.pr} (${res.sha}) does not match the tree the queue tested. Check ${config.baseBranch} before resuming.`);
    log(`#${a.pr}: merged but tree differs from the tested tree, queue paused`);
    return false;
  }
  log(`#${a.pr}: merged as ${res.sha} (${a.via})`);
  return true;
}

export async function execute(gh, config, a, log) {
  // decide() never asks for these in shadow mode; this is the backstop.
  if (config.mode === 'shadow' && ['merge', 'dequeue', 'pause'].includes(a.type)) {
    log(`shadow: blocked a ${a.type}${a.pr ? ` of #${a.pr}` : ''}`);
    return false;
  }
  switch (a.type) {
    case 'shadow':
      log(`shadow: #${a.pr} would ${a.would}${a.reason ? `: ${a.reason}` : ''}`);
      return false;
    case 'idle':
      log(`idle: ${a.reason}`);
      return false;
    case 'cleanup':
      await deleteTestBranch(gh, config, a.pr);
      log(`#${a.pr}: no longer queued, deleted its test branch`);
      return false;
    case 'dequeue':
      await dequeue(gh, config, a.pr, a.reason, a.url);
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
