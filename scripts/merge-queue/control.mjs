// Manual control of the queue, run from the "Merge queue control" workflow
// (Actions tab, or `gh workflow run merge-queue-control.yml -f action=...`).
// Replaces comment commands: those woke the queue on every comment, and a busy
// queue could drop them.
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { github } from './github.mjs';
import { loadConfig } from './config.mjs';
import { isPaused, snapshot } from './snapshot.mjs';
import { ControlTiming as timing } from './timing.mjs';
import { comment, deleteTestBranch, dispatchCi, pause, removeLabels } from './execute.mjs';
import { setStatusCheck, statusText } from './status.mjs';

const RANK = { none: 0, read: 1, triage: 2, write: 3, maintain: 4, admin: 5 };
const NEEDS = { status: 'write', pause: 'maintain', resume: 'maintain', 'land-now': 'maintain' };

export class ControlError extends Error {}

async function roleOf(gh, login) {
  try {
    const p = await gh.get(`/collaborators/${encodeURIComponent(login)}/permission`);
    return p?.role_name ?? p?.permission ?? 'none';
  } catch (e) {
    if (e.status === 404) return 'none';
    throw e;
  }
}

export async function wakeQueue(gh, config) {
  await gh.req('POST', `/actions/workflows/${config.queueWorkflow ?? 'merge-queue.yml'}/dispatches`, { ref: config.baseBranch });
}

async function waitForQueueIdle(gh, config, log) {
  const file = config.queueWorkflow ?? 'merge-queue.yml';
  for (let waited = 0; ; waited += timing.pollMs) {
    const { workflow_runs: runs = [] } = await gh.get(`/actions/workflows/${file}/runs?status=in_progress&per_page=5`);
    if (!runs.length) return;
    if (waited >= timing.maxWaitMs) throw new ControlError('a queue run is still running after 5 minutes; nothing was merged. Try again.');
    if (waited === 0) log('waiting for the running queue run to finish');
    await timing.sleep(timing.pollMs);
  }
}

async function landNow(gh, config, number, user, reason, log) {
  const pr = await gh.get(`/pulls/${number}`).catch((e) => {
    if (e.status === 404) return null;
    throw e;
  });
  if (!pr || pr.state !== 'open') throw new ControlError(`#${number} is not an open PR.`);
  if (pr.base?.ref !== config.baseBranch) throw new ControlError(`#${number} targets ${pr.base?.ref}, not ${config.baseBranch}.`);
  if (config.mode !== 'on') {
    log(`mode is ${config.mode}: would land #${number} now without a queue test`);
    return;
  }
  // Pause the queue and let any running queue run finish first, so the two never merge
  // at the same moment (a queue merge could otherwise land on top of this one untested).
  const ours = (await isPaused(gh, config)) ? null : await pause(gh, config, `@${user}`, `land-now of #${number} in progress. The queue resumes by itself when it is done.`);
  let res;
  try {
    await waitForQueueIdle(gh, config, log);
    res = await gh.req('PUT', `/pulls/${number}/merge`, {
      merge_method: 'squash',
      sha: pr.head.sha,
      commit_title: `${pr.title} (#${number})`,
    });
  } finally {
    if (ours) {
      await gh.req('PATCH', `/issues/${ours.number}`, { state: 'closed' });
      await wakeQueue(gh, config);
    }
  }
  await removeLabels(gh, config, number);
  await deleteTestBranch(gh, config, number);
  // CI on the new main: if it fails, the queue pauses itself (checkMain).
  await dispatchCi(gh, config, config.baseBranch);
  await comment(gh, number, [
    `Landed by @${user} with merge queue control (land-now), without a queue test.`,
    '', `Reason: ${reason}`, '', `Commit: ${res.sha}`, '',
    `CI was started on ${config.baseBranch}. If it fails, the queue pauses itself until ${config.baseBranch} is fixed.`,
  ].join('\n'));
  await setStatusCheck(gh, config, pr.head.sha, { conclusion: 'success', title: `Landed without a queue test as ${res.sha.slice(0, 7)}`, summary: `land-now by @${user}: ${reason}` }, log);
  log(`landed #${number} as ${res.sha}`);
}

export async function control(gh, config, { action, pr, reason, actor }, log = console.log) {
  const need = NEEDS[action];
  if (!need) throw new ControlError(`Unknown action "${action}". Use one of: ${Object.keys(NEEDS).join(', ')}.`);
  const role = await roleOf(gh, actor);
  if ((RANK[role] ?? 0) < RANK[need]) throw new ControlError(`@${actor} has ${role} access; ${action} needs ${need}.`);
  reason = (reason ?? '').trim();
  log(`@${actor}: ${action}${pr ? ` #${pr}` : ''}${reason ? ` (${reason})` : ''}`);

  switch (action) {
    case 'status':
      log(statusText(await snapshot(gh, config)));
      return;
    case 'pause':
      if (!reason) throw new ControlError('pause needs a reason.');
      if (await isPaused(gh, config)) {
        log('the queue is already paused');
        return;
      }
      await pause(gh, config, `@${actor}`, reason);
      log('merge queue paused');
      return;
    case 'resume': {
      const open = await gh.get(`/issues?state=open&labels=${encodeURIComponent(config.labels.paused)}`);
      for (const i of open) {
        await comment(gh, i.number, `Resumed by @${actor}.`);
        await gh.req('PATCH', `/issues/${i.number}`, { state: 'closed' });
      }
      log(open.length ? 'merge queue resumed' : 'the queue was not paused');
      await wakeQueue(gh, config);
      return;
    }
    case 'land-now': {
      const m = /^#?(\d+)$/.exec(String(pr ?? '').trim());
      if (!m || Number(m[1]) <= 0) throw new ControlError('land-now needs a PR number, like 12 or #12.');
      const number = Number(m[1]);
      if (!reason) throw new ControlError('land-now needs a reason.');
      await landNow(gh, config, number, actor, reason, log);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const config = loadConfig();
  const gh = github({ token: env.GH_TOKEN, repo: env.GITHUB_REPOSITORY, api: env.GITHUB_API_URL });
  const lines = [];
  const log = (l) => { console.log(l); lines.push(l); };
  try {
    await control(gh, config, {
      action: env.INPUT_ACTION, pr: env.INPUT_PR, reason: env.INPUT_REASON, actor: env.GITHUB_TRIGGERING_ACTOR || env.GITHUB_ACTOR,
    }, log);
  } catch (e) {
    log(`Failed: ${e.message}`);
    process.exitCode = 1;
  } finally {
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `### Merge queue control\n\n\`\`\`\n${lines.join('\n')}\n\`\`\`\n`);
  }
}
