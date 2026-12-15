// Runs on every push to the default branch. Anything that did not land through
// the queue App (a break-glass admin merge, a direct push) gets a bypass issue
// and a CI run on the new head. Uses the workflow's own GITHUB_TOKEN, not the App key.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { github } from './github.mjs';

export function bypassReason(message) {
  return message.match(/^Bypass-reason:\s*(.+)$/im)?.[1].trim() ?? null;
}

export async function audit(gh, config, event, actor) {
  // The push event names who pushed; queue merges are pushed by the App's bot user.
  // (The commit-to-PR endpoint omits merged_by, so it cannot be used for this.)
  const bot = `${config.appSlug}[bot]`;
  const pusher = event.pusher?.name ?? actor;
  if (pusher === bot) {
    console.log('pushed by the queue App');
    return [];
  }
  const unqueued = [];
  for (const c of event.commits ?? []) {
    const pulls = await gh.get(`/commits/${c.id}/pulls`);
    unqueued.push({ ...c, pr: pulls.find((p) => p.merge_commit_sha === c.id)?.number });
  }

  if (unqueued.length) {
    const short = event.after.slice(0, 7);
    const body = [
      `Pushed to \`${config.baseBranch}\` by @${pusher} without the merge queue.`,
      '',
      ...unqueued.map((c) => {
        const reason = bypassReason(c.message) ?? '**missing** (add a `Bypass-reason:` trailer next time)';
        return `- ${c.id.slice(0, 7)}${c.pr ? ` (#${c.pr})` : ''} ${c.message.split('\n')[0]}\n  Bypass-reason: ${reason}`;
      }),
      '',
      `CI was started on ${short}. Close this issue once it is green and the reason is recorded.`,
    ].join('\n');
    await gh.req('POST', '/issues', {
      title: `Queue bypass: ${short} pushed to ${config.baseBranch}`,
      body,
      labels: [config.labels.bypass],
    });
    await gh.req('POST', `/actions/workflows/${config.ciWorkflow}/dispatches`, { ref: config.baseBranch });
    console.log(`opened bypass issue for ${unqueued.length} commit(s)`);
  } else {
    console.log('all commits landed through the queue');
  }
  return unqueued;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const config = JSON.parse(readFileSync('.github/merge-queue.json', 'utf8'));
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const gh = github({ token: env.GH_TOKEN, repo: env.GITHUB_REPOSITORY, api: env.GITHUB_API_URL });
  await audit(gh, config, event, env.GITHUB_ACTOR);
}
