// Entry point for the merge-queue workflow. Reads config from the checked-out
// default branch, checks main's own CI, then reconciles.
import { appendFileSync, readFileSync } from 'node:fs';
import { github } from './github.mjs';
import { snapshot } from './snapshot.mjs';
import { decide, queueOrder } from './decide.mjs';
import { execute, pauseIfStuck } from './execute.mjs';
import { checkMain } from './audit.mjs';
import { loadConfig } from './config.mjs';
import { clearStatusChecks, queueStatus, statusText, syncStatusChecks } from './status.mjs';

const env = process.env;
const config = loadConfig();
const gh = github({ token: env.GH_TOKEN, repo: env.GITHUB_REPOSITORY, api: env.GITHUB_API_URL });
const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) : {};
// e.g. "owner/repo/.github/workflows/merge-queue.yml@refs/heads/main"
const workflowFile = env.GITHUB_WORKFLOW_REF?.match(/\/([^/@]+)@/)?.[1];

const lines = [];
const log = (msg) => {
  console.log(msg);
  lines.push(`- ${msg}`);
};
let last = null;

async function reconcile(overrides = {}) {
  for (let step = 1; step <= config.maxStepsPerRun; step++) {
    last = await snapshot(gh, config, Date.now(), overrides);
    const actions = decide(last);
    if (config.mode === 'dry-run') {
      for (const a of actions) log(`dry-run: would ${JSON.stringify(a)}`);
      return;
    }
    const checks = config.mode === 'on' ? await syncStatusChecks(gh, config, queueStatus(last, actions), log) : {};
    let again = false;
    for (const a of actions) again = (await execute(gh, config, { ...a, statusCheck: checks[a.pr] }, log)) || again;
    if (!again) return;
  }
  log(`stopped after ${config.maxStepsPerRun} steps; the next trigger continues`);
}

try {
  const overrides = (config.mode === 'on' && (await checkMain(gh, config, log))) || {};
  await reconcile(overrides);
  // A PR event (label removed, PR closed) arrives through the trigger workflow.
  const pulls = event.workflow_run?.pull_requests ?? [];
  if (config.mode === 'on' && pulls.length && last) {
    await clearStatusChecks(gh, config, pulls, new Set(queueOrder(last.prs, config).map((p) => p.number)), log);
  }
} catch (e) {
  await pauseIfStuck(gh, config, workflowFile, e, log).catch((p) => console.log(`could not check for repeated failures: ${p.message}`));
  throw e;
} finally {
  if (env.GITHUB_STEP_SUMMARY) {
    const queue = last ? `\n\n\`\`\`\n${statusText(last)}\n\`\`\`` : '';
    appendFileSync(env.GITHUB_STEP_SUMMARY, `### Merge queue\n\n${lines.join('\n') || '- nothing to do'}${queue}\n`);
  }
}
