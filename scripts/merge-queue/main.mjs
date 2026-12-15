// Entry point for the merge-queue workflow. Reads config from the checked-out
// default branch, handles a /queue command if there is one, then reconciles.
import { appendFileSync, readFileSync } from 'node:fs';
import { github } from './github.mjs';
import { snapshot } from './snapshot.mjs';
import { decide } from './decide.mjs';
import { execute } from './execute.mjs';
import { handleComment } from './commands.mjs';
import { checkMainRun } from './audit.mjs';

const env = process.env;
const config = JSON.parse(readFileSync('.github/merge-queue.json', 'utf8'));
const gh = github({ token: env.GH_TOKEN, repo: env.GITHUB_REPOSITORY, api: env.GITHUB_API_URL });
const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) : {};

const lines = [];
const log = (msg) => {
  console.log(msg);
  lines.push(`- ${msg}`);
};

async function reconcile(overrides = {}) {
  for (let step = 1; step <= config.maxStepsPerRun; step++) {
    const actions = decide(await snapshot(gh, config, Date.now(), overrides));
    if (config.mode === 'dry-run') {
      for (const a of actions) log(`dry-run: would ${JSON.stringify(a)}`);
      return;
    }
    let again = false;
    for (const a of actions) again = (await execute(gh, config, a, log)) || again;
    if (!again) return;
  }
  log(`stopped after ${config.maxStepsPerRun} steps; the next trigger continues`);
}

try {
  let result = null;
  if (env.GITHUB_EVENT_NAME === 'issue_comment') result = await handleComment(gh, config, event, log);
  if (env.GITHUB_EVENT_NAME === 'workflow_run' && config.mode === 'on') result = await checkMainRun(gh, config, event.workflow_run, log);
  await reconcile(typeof result === 'object' && result ? result : {});
} finally {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `### Merge queue\n\n${lines.join('\n') || '- nothing to do'}\n`);
}
