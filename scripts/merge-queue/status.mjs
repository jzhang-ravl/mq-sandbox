// The "Merge queue" check on each queued PR, and the text form of the whole queue.
// Status writes are for people only: a failed write is logged, never fatal.
import { checkState, decide, queueOrder } from './decide.mjs';
import { STATUS_CHECK } from './snapshot.mjs';

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

function upNow(action, test) {
  if (action?.type === 'merge') return 'Merging';
  if (action?.type === 'build') return 'Testing with the latest main';
  if (action?.type === 'rerun') return 'Re-running queue CI';
  if (!test?.run) return 'Starting queue CI';
  if (test.run.status === 'completed') return 'Queue CI finished, deciding';
  if (test.run.status !== 'in_progress') return 'Queue CI is waiting for a runner';
  return 'Testing with the latest main';
}

// What each queued PR's check should say, given decide()'s actions for this snapshot.
export function queueStatus(s, actions) {
  const { config } = s;
  const removed = new Set(actions.filter((a) => a.type === 'dequeue').map((a) => a.pr));
  const queue = queueOrder(s.prs, config).filter((p) => !removed.has(p.number));
  const act = actions.find((a) => a.pr && !['cleanup', 'dequeue'].includes(a.type));
  const out = {};
  queue.forEach((pr, i) => {
    const pos = `${ordinal(i + 1)} of ${queue.length}`;
    const state = checkState(pr, config.requiredChecks).state;
    const t = s.tests[pr.number];
    const test = t && !t.incomplete && t.head === pr.headSha ? t : null;
    let d;
    if (s.paused) d = { status: 'queued', title: `Queue paused (${pos} in line)` };
    else if (state === 'fail') d = { status: 'queued', title: `Waiting: this PR's checks are failing (${pos} in line)` };
    else if (state === 'pending') d = { status: 'queued', title: `Waiting for this PR's checks (${pos} in line)` };
    else if (act?.pr === pr.number || test) d = { status: 'in_progress', title: upNow(act?.pr === pr.number ? act : null, test), url: test?.run?.url };
    else d = { status: 'queued', title: `${pos} in line` };
    out[pr.number] = { sha: pr.headSha, current: pr.statusCheck, ...d };
  });
  return out;
}

const SUMMARY = 'The merge queue tests each PR on top of the latest main, one at a time, oldest label first. '
  + 'Remove the label to leave the queue. Each queue run\'s summary in the Actions tab lists the whole queue.';

// Creates or updates the PR's "Merge queue" check. `current` is the existing one, if known.
export async function setStatusCheck(gh, config, sha, { status, conclusion, title, summary, url, current }, log = console.log) {
  const body = {
    status: conclusion ? 'completed' : status,
    ...(conclusion ? { conclusion } : {}),
    output: { title, summary: summary ?? SUMMARY },
    ...(url ? { details_url: url } : {}),
  };
  try {
    // A completed check is not reopened: a new one replaces it.
    if (current && current.status !== 'completed') await gh.req('PATCH', `/check-runs/${current.id}`, body);
    else await gh.req('POST', '/check-runs', { name: STATUS_CHECK, head_sha: sha, ...body });
  } catch (e) {
    log(`could not update the ${STATUS_CHECK} check on ${sha.slice(0, 7)}: ${e.message}`);
  }
}

export async function syncStatusChecks(gh, config, statuses, log) {
  for (const d of Object.values(statuses)) {
    if (d.current && d.current.title === d.title && d.current.status === d.status) continue;
    await setStatusCheck(gh, config, d.sha, d, log);
  }
}

// PRs that just left the queue by hand (label removed) still show their last state; close it.
export async function clearStatusChecks(gh, config, pulls, queuedNumbers, log) {
  for (const p of pulls) {
    if (queuedNumbers.has(p.number) || !p.head?.sha) continue;
    const { check_runs: runs = [] } = await gh.get(`/commits/${p.head.sha}/check-runs?check_name=${encodeURIComponent(STATUS_CHECK)}&filter=latest`);
    const mine = runs.filter((r) => r.app?.slug === config.appSlug).sort((a, b) => b.id - a.id)[0];
    if (!mine || mine.status === 'completed') continue;
    await setStatusCheck(gh, config, p.head.sha, { conclusion: 'neutral', title: 'Not in the merge queue', current: mine }, log);
  }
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
