// Runs on every push to the default branch. Anything that did not land through
// the queue App (a break-glass admin merge, a direct push) is recorded and gets a
// CI run on the new head. Runs with the App token: CI started with GITHUB_TOKEN
// would not wake the queue when it finishes, so a red main would go unnoticed.
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { github } from './github.mjs';
import { isPaused, mainSha } from './snapshot.mjs';
import { pause } from './execute.mjs';
import { classifyAttempt } from './decide.mjs';
import { loadConfig } from './config.mjs';

export function bypassReason(message) {
  return message.match(/^Bypass-reason:\s*(.+)$/im)?.[1].trim() ?? null;
}

// Bypasses are recorded where people look for them (a comment on the PR, a
// warning on the audit run), not as issues: an issue means someone must act.
// The CI run started here is what matters; if it fails, checkMainRun pauses the queue.
export async function audit(gh, config, event, actor, log = console.log) {
  // Until the queue is the way in, merging by hand is normal, not a bypass.
  if (config.mode !== 'on') {
    log(`mode is ${config.mode}: pushes to ${config.baseBranch} are not recorded`);
    return [];
  }
  // The push event names who pushed; queue merges are pushed by the App's bot user.
  // (The commit-to-PR endpoint omits merged_by, so it cannot be used for this.)
  const bot = `${config.appSlug}[bot]`;
  const pusher = event.pusher?.name ?? actor;
  if (pusher === bot) {
    log('pushed by the queue App');
    return [];
  }
  const unqueued = [];
  for (const c of event.commits ?? []) {
    const pulls = await gh.get(`/commits/${c.id}/pulls`);
    unqueued.push({ ...c, pr: pulls.find((p) => p.merge_commit_sha === c.id)?.number });
  }
  if (!unqueued.length) {
    log('all commits landed through the queue');
    return [];
  }

  await gh.req('POST', `/actions/workflows/${config.ciWorkflow}/dispatches`, { ref: config.baseBranch });
  const short = event.after.slice(0, 7);
  for (const c of unqueued) {
    const reason = bypassReason(c.message);
    const line = `${c.id.slice(0, 7)} pushed to ${config.baseBranch} by ${pusher} without the merge queue. Bypass-reason: ${reason ?? 'missing'}`;
    console.log(`::warning title=Merge queue bypass::${line}`);
    log(`- ${c.id.slice(0, 7)}${c.pr ? ` (#${c.pr})` : ''} ${c.message.split('\n')[0]}: Bypass-reason: ${reason ?? '**missing**'}`);
    if (c.pr) {
      await gh.req('POST', `/issues/${c.pr}/comments`, {
        body: [
          `Merged into \`${config.baseBranch}\` by @${pusher} without the merge queue.`,
          '',
          `Bypass-reason: ${reason ?? '**missing** (add a `Bypass-reason:` line to the commit message next time)'}`,
          '',
          `CI was started on ${short}. If it fails, the queue pauses itself until ${config.baseBranch} is fixed.`,
        ].join('\n'),
      });
    }
  }
  log(`CI started on ${short}`);
  return unqueued;
}

// Called on every queue run (not per event: a busy queue can drop events). Looks at
// the CI run that the audit or land-now started on the current main. If main is red,
// every queue test would fail, so the queue pauses itself. Returns { paused: true }
// when it paused.
export async function checkMain(gh, config, log = console.log) {
  const sha = await mainSha(gh, config);
  const { workflow_runs: runs = [] } = await gh.get(
    `/actions/workflows/${config.ciWorkflow}/runs?branch=${encodeURIComponent(config.baseBranch)}&event=workflow_dispatch&head_sha=${sha}&per_page=1`,
  );
  const run = runs[0];
  if (!run || run.status !== 'completed') return null;
  return checkMainRun(gh, config, run, log, sha);
}

// A re-run asked for by an earlier queue run may not show yet: GitHub then refuses a second one.
const rerun = (gh, path) => gh.req('POST', path).catch((e) => {
  if (![403, 409].includes(e.status)) throw e;
});

export async function checkMainRun(gh, config, run, log = console.log, sha = null) {
  if (!run || run.head_branch !== config.baseBranch || run.event !== 'workflow_dispatch') return null;
  if (!run.path?.endsWith(`/${config.ciWorkflow}`)) return null;
  if (['success', 'cancelled', 'skipped'].includes(run.conclusion)) return null;
  // GitHub or runner trouble says nothing about main: re-run it, and never pause for it.
  const jobs = await gh.paginate(`/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`, 'jobs');
  if (classifyAttempt(run.conclusion, jobs) === 'infra') {
    if (run.run_attempt <= 1 + (config.infraRetries ?? 3)) {
      await rerun(gh, `/actions/runs/${run.id}/rerun`);
      log(`CI on ${config.baseBranch} at ${run.head_sha.slice(0, 7)} hit a GitHub or runner error, re-running`);
    } else {
      log(`CI on ${config.baseBranch} at ${run.head_sha.slice(0, 7)} keeps hitting GitHub or runner errors; not pausing for it`);
    }
    return null;
  }
  if (run.run_attempt <= config.flakeRetries) {
    await rerun(gh, `/actions/runs/${run.id}/rerun-failed-jobs`);
    log(`CI failed on ${config.baseBranch} at ${run.head_sha.slice(0, 7)}, re-running failed jobs once`);
    return null;
  }
  if ((sha ?? (await mainSha(gh, config))) !== run.head_sha) return null;
  if (await isPaused(gh, config)) return null;
  // Already paused for this run and resumed by someone: don't pause again for it.
  const past = await gh.get(`/issues?state=closed&labels=${encodeURIComponent(config.labels.paused)}&per_page=20`);
  if (past.some((i) => i.body?.includes(run.html_url))) return null;
  await pause(gh, config, 'the merge queue',
    `CI failed on \`${config.baseBranch}\` at ${run.head_sha.slice(0, 7)} after a change that skipped the queue (${run.html_url}). ` +
    `Every queue test would fail until it is fixed. Fix ${config.baseBranch} (for example with land-now in Merge queue control), then resume.`);
  log(`CI failed on ${config.baseBranch} at ${run.head_sha.slice(0, 7)}: queue paused`);
  return { paused: true };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const config = loadConfig();
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const gh = github({ token: env.GH_TOKEN, repo: env.GITHUB_REPOSITORY, api: env.GITHUB_API_URL });
  const lines = [];
  await audit(gh, config, event, env.GITHUB_ACTOR, (l) => { console.log(l); lines.push(l); });
  if (env.GITHUB_STEP_SUMMARY && lines.length) appendFileSync(env.GITHUB_STEP_SUMMARY, `### Merge queue audit\n\n${lines.join('\n')}\n`);
}
