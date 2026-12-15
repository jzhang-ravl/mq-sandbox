// The "Merge queue" check on each queued PR, and the text form of the whole queue.
// Status writes are for people only: a failed write is logged, never fatal.
import { checkState, decide, queueOrder } from './decide.mjs';
import { STATUS_CHECK, ownCheck } from './snapshot.mjs';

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
    else if (act?.type === 'merge' && act.pr === pr.number && /^Refused since /.test(pr.statusCheck?.summary ?? '')) {
      // Mid-retry of a "not yet" refusal: the check holds when the refusals started, so leave it.
      d = { status: pr.statusCheck.status, title: pr.statusCheck.title };
    } else if (act?.pr === pr.number || test) d = { status: 'in_progress', title: upNow(act?.pr === pr.number ? act : null, test), url: test?.run?.url };
    else d = { status: 'queued', title: `${pos} in line` };
    out[pr.number] = { sha: pr.headSha, current: pr.statusCheck, ...d };
  });
  return out;
}

const SUMMARY = 'The merge queue tests each PR on top of the latest main, one at a time, oldest label first. '
  + 'Remove the label to leave the queue. Each queue run\'s summary in the Actions tab lists the whole queue.';

// The queue's open or latest "Merge queue" check on a commit, read fresh.
export async function findStatusCheck(gh, config, sha) {
  const { check_runs: runs = [] } = await gh.get(`/commits/${sha}/check-runs?check_name=${encodeURIComponent(STATUS_CHECK)}&filter=latest`);
  return ownCheck(runs, config);
}

// Creates or updates the PR's "Merge queue" check. `current` is the existing one, if known;
// without it the check is looked up, so an open one is updated rather than left behind.
// Returns the check as it now stands, or null if the write failed.
export async function setStatusCheck(gh, config, sha, { status, conclusion, title, summary, url, current }, log = console.log) {
  const body = {
    status: conclusion ? 'completed' : status,
    ...(conclusion ? { conclusion } : {}),
    output: { title, summary: summary ?? SUMMARY },
    ...(url ? { details_url: url } : {}),
  };
  try {
    current ??= await findStatusCheck(gh, config, sha);
    // A completed check is not reopened: a new one replaces it.
    const res = current && current.status !== 'completed'
      ? await gh.req('PATCH', `/check-runs/${current.id}`, body)
      : await gh.req('POST', '/check-runs', { name: STATUS_CHECK, head_sha: sha, ...body });
    return { id: res?.id ?? current?.id, status: body.status, conclusion, title, summary: body.output.summary };
  } catch (e) {
    log(`could not update the ${STATUS_CHECK} check on ${sha.slice(0, 7)}: ${e.message}`);
    return null;
  }
}

// Returns each PR's check as it now stands, so later writes in the same run update it.
export async function syncStatusChecks(gh, config, statuses, log) {
  const now = {};
  for (const [pr, d] of Object.entries(statuses)) {
    now[pr] = d.current;
    if (d.current && d.current.title === d.title && d.current.status === d.status) continue;
    // Fresh PRs (no check yet) need no lookup; existing ones were read by the snapshot.
    now[pr] = (await setStatusCheck(gh, config, d.sha, { ...d, current: d.current ?? false }, log)) ?? d.current;
  }
  return now;
}

// PRs that just left the queue by hand (label removed) still show their last state; close it.
export async function clearStatusChecks(gh, config, pulls, queuedNumbers, log) {
  for (const p of pulls) {
    if (queuedNumbers.has(p.number) || !p.head?.sha) continue;
    const mine = await findStatusCheck(gh, config, p.head.sha);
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
