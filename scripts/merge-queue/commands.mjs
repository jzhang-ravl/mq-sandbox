// `/queue` comment commands.
import { decide, queueOrder, checkState } from './decide.mjs';
import { snapshot } from './snapshot.mjs';
import { comment, deleteTestBranch, pause, removeLabels } from './execute.mjs';

const RANK = { none: 0, read: 1, triage: 2, write: 3, maintain: 4, admin: 5 };
const NEEDS = { add: 'write', status: 'write', pause: 'maintain', resume: 'maintain', 'land-now': 'maintain' };

export const HELP = [
  'Merge queue commands:',
  '- `/queue` on a PR: add it to the queue',
  '- `/queue status`: show the queue',
  '- `/queue pause <reason>` / `/queue resume` (maintainers)',
  '- `/queue land-now #<pr> <reason>`: merge without a queue test (maintainers, emergencies only)',
].join('\n');

export function parseCommand(body) {
  const m = (body ?? '').trim().split('\n')[0].trim().match(/^\/queue(?:\s+(\S+))?(?:\s+(.*))?$/);
  if (!m) return null;
  return { cmd: (m[1] ?? 'add').toLowerCase(), rest: (m[2] ?? '').trim() };
}

export function parseLandNow(rest) {
  const m = rest.match(/^#?(\d+)\s+(\S.*)$/s);
  return m ? { pr: Number(m[1]), reason: m[2].trim() } : null;
}

async function roleOf(gh, login) {
  const p = await gh.get(`/collaborators/${encodeURIComponent(login)}/permission`).catch(() => null);
  return p?.role_name ?? p?.permission ?? 'none';
}

export function statusText(s) {
  const { config } = s;
  const queue = queueOrder(s.prs, config);
  const lines = [`Merge queue: mode ${config.mode}, ${s.paused ? 'paused' : 'running'}.`, ''];
  if (!queue.length) lines.push('The queue is empty.');
  queue.forEach((pr, i) => {
    const t = s.tests[pr.number];
    let state;
    if (t?.run && !t.incomplete) {
      state = `${t.run.status === 'completed' ? `queue CI ${t.run.conclusion}` : 'testing'} (${t.run.url})`;
    } else {
      state = { pass: 'ready', pending: 'waiting for PR checks', fail: 'PR checks failing' }[checkState(pr, config.requiredChecks).state];
    }
    lines.push(`${i + 1}. #${pr.number} ${pr.title}${pr.hotfix ? ' (hotfix)' : ''}: ${state}`);
  });
  const next = decide(s).find((a) => a.type !== 'cleanup');
  if (next) lines.push('', `Next: ${next.type}${next.pr ? ` #${next.pr}` : ''}${next.reason ? ` (${next.reason})` : ''}`);
  return lines.join('\n');
}

async function landNow(gh, config, issue, user, rest) {
  const args = parseLandNow(rest);
  if (!args) return comment(gh, issue, 'Usage: `/queue land-now #<pr> <reason>`. A reason is required.');
  const pr = await gh.get(`/pulls/${args.pr}`).catch(() => null);
  if (!pr || pr.state !== 'open') return comment(gh, issue, `#${args.pr} is not an open PR.`);
  if (config.mode !== 'on') return comment(gh, issue, `Mode is ${config.mode}: would land #${args.pr} now without a queue test.`);

  let res;
  try {
    res = await gh.req('PUT', `/pulls/${args.pr}/merge`, {
      merge_method: 'squash',
      sha: pr.head.sha,
      commit_title: `${pr.title} (#${args.pr})`,
    });
  } catch (e) {
    return comment(gh, issue, `Could not land #${args.pr}: ${e.message}`);
  }
  await removeLabels(gh, config, args.pr);
  await deleteTestBranch(gh, config, args.pr);
  // CI on the new main: if it fails, the queue pauses itself (checkMainRun).
  await gh.req('POST', `/actions/workflows/${config.ciWorkflow}/dispatches`, { ref: config.baseBranch });
  const note = `Landed by @${user} with \`/queue land-now\`, without a queue test.\n\nReason: ${args.reason}\n\nCommit: ${res.sha}\n\nCI was started on ${config.baseBranch}. If it fails, the queue pauses itself until ${config.baseBranch} is fixed.`;
  await comment(gh, args.pr, note);
  if (issue !== args.pr) await comment(gh, issue, `Landed #${args.pr} as ${res.sha}.`);
}

// Returns { paused } when the command changed the pause state, so the same run
// can act on it without waiting for GitHub's issue list to catch up.
export async function handleComment(gh, config, event, log) {
  const c = parseCommand(event.comment?.body);
  if (!c) return false;
  const issue = event.issue.number;
  const user = event.comment.user.login;
  const need = NEEDS[c.cmd];
  if (!need) {
    await comment(gh, issue, HELP);
    return false;
  }
  const role = await roleOf(gh, user);
  if ((RANK[role] ?? 0) < RANK[need]) {
    await comment(gh, issue, `@${user}, \`/queue ${c.cmd}\` needs ${need} access.`);
    return false;
  }
  log(`command from @${user}: /queue ${c.cmd} ${c.rest}`.trim());

  switch (c.cmd) {
    case 'add':
      if (!event.issue.pull_request) {
        await comment(gh, issue, '`/queue` only works on a pull request.');
        return false;
      }
      await gh.req('POST', `/issues/${issue}/labels`, { labels: [config.labels.queue] });
      return true;
    case 'status':
      await comment(gh, issue, statusText(await snapshot(gh, config)));
      return false;
    case 'pause':
      if (!c.rest) {
        await comment(gh, issue, 'Usage: `/queue pause <reason>`.');
        return false;
      }
      await pause(gh, config, `@${user}`, c.rest);
      await comment(gh, issue, 'Merge queue paused.');
      return { paused: true };
    case 'resume': {
      const open = await gh.get(`/issues?state=open&labels=${encodeURIComponent(config.labels.paused)}`);
      for (const i of open) {
        await comment(gh, i.number, `Resumed by @${user}.`);
        await gh.req('PATCH', `/issues/${i.number}`, { state: 'closed' });
      }
      await comment(gh, issue, open.length ? 'Merge queue resumed.' : 'The queue was not paused.');
      return { paused: false };
    }
    case 'land-now':
      await landNow(gh, config, issue, user, c.rest);
      return true;
  }
  return false;
}
