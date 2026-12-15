// Executor, command and audit tests against a fake GitHub that records calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execute } from '../execute.mjs';
import { handleComment, parseCommand, parseLandNow } from '../commands.mjs';
import { audit, bypassReason, checkMainRun } from '../audit.mjs';
import { github } from '../github.mjs';
import { GitHubError } from '../github.mjs';

const config = {
  mode: 'on',
  baseBranch: 'main',
  appSlug: 'mq-app',
  labels: { queue: 'queue', hotfix: 'queue:hotfix', paused: 'queue:paused', bypass: 'queue-bypass' },
  requiredChecks: ['Tests'],
  ciWorkflow: 'ci.yml',
  testBranchPrefix: 'mq/',
  ciTimeoutMinutes: 20,
  flakeRetries: 1,
};

// routes: { 'METHOD /path': value | (body) => value }. A thrown GitHubError simulates an API error.
function fakeGitHub(routes = {}) {
  const calls = [];
  const gh = {
    calls,
    async req(method, path, body) {
      calls.push({ method, path, body });
      const key = `${method} ${path}`;
      if (!(key in routes)) return method === 'GET' ? [] : null;
      const r = routes[key];
      return typeof r === 'function' ? r(body) : structuredClone(r);
    },
    get(path) { return this.req('GET', path); },
    async paginate(path) { return this.req('GET', path); },
  };
  return gh;
}
const fail = (status, msg = 'nope') => () => { throw new GitHubError(status, msg, 'X', 'y'); };
const has = (gh, method, path) => gh.calls.some((c) => c.method === method && c.path === path);
const comments = (gh, n) => gh.calls.filter((c) => c.method === 'POST' && c.path === `/issues/${n}/comments`).map((c) => c.body.body);
const noop = () => {};

test('build: creates mq branch from main, merges the PR via the API, dispatches CI', async () => {
  const gh = fakeGitHub({
    'PATCH /git/refs/heads/mq/4': fail(422, 'Reference does not exist'),
    'POST /merges': { sha: 'm4' },
  });
  const again = await execute(gh, config, { type: 'build', pr: 4, head: 'h4', base: 'main1', reason: 'r' }, noop);
  assert.equal(again, false);
  const create = gh.calls.find((c) => c.path === '/git/refs');
  assert.deepEqual(create.body, { ref: 'refs/heads/mq/4', sha: 'main1' });
  assert.equal(gh.calls.find((c) => c.path === '/merges').body.head, 'h4');
  assert.deepEqual(gh.calls.at(-1), { method: 'POST', path: '/actions/workflows/ci.yml/dispatches', body: { ref: 'mq/4' } });
});

test('build: conflict removes the PR, deletes the branch, explains why, no CI', async () => {
  const gh = fakeGitHub({ 'POST /merges': fail(409, 'Merge conflict') });
  const again = await execute(gh, config, { type: 'build', pr: 4, head: 'h4', base: 'main1' }, noop);
  assert.equal(again, true);
  assert.ok(has(gh, 'DELETE', '/issues/4/labels/queue'));
  assert.ok(has(gh, 'DELETE', '/issues/4/labels/queue%3Ahotfix'));
  assert.ok(has(gh, 'DELETE', '/git/refs/heads/mq/4'));
  assert.match(comments(gh, 4)[0], /conflicts with main/);
  assert.ok(!gh.calls.some((c) => c.path.includes('dispatches')));
});

test('build: nothing to merge (204) removes the PR', async () => {
  const gh = fakeGitHub({ 'POST /merges': null });
  await execute(gh, config, { type: 'build', pr: 4, head: 'h4', base: 'main1' }, noop);
  assert.match(comments(gh, 4)[0], /already on main/);
});

test('build: passes configured dispatch inputs', async () => {
  const gh = fakeGitHub({ 'POST /merges': { sha: 'm4' } });
  const cfg = { ...config, ciDispatchInputs: { update_baseline: 'false' } };
  await execute(gh, cfg, { type: 'build', pr: 4, head: 'h4', base: 'main1' }, noop);
  assert.deepEqual(gh.calls.at(-1).body, { ref: 'mq/4', inputs: { update_baseline: 'false' } });
});

test('merge: squash title is "<PR title> (#n)"', async () => {
  const gh = fakeGitHub({
    'GET /git/ref/heads/main': { object: { sha: 'main1' } },
    'PUT /pulls/4/merge': { sha: 'new1' },
    'GET /git/commits/new1': { tree: { sha: 't' } },
  });
  await execute(gh, config, { type: 'merge', pr: 4, title: 'Add thing', head: 'h4', base: 'main1', expectTree: 't' }, noop);
  assert.equal(gh.calls.find((c) => c.method === 'PUT').body.commit_title, 'Add thing (#4)');
});

test('merge: main moved since the decision, so no merge call', async () => {
  const gh = fakeGitHub({ 'GET /git/ref/heads/main': { object: { sha: 'main2' } } });
  const again = await execute(gh, config, { type: 'merge', pr: 4, head: 'h4', base: 'main1', expectTree: 't' }, noop);
  assert.equal(again, true);
  assert.ok(!gh.calls.some((c) => c.method === 'PUT'));
});

test('merge: squash-merges pinned to the tested head and deletes the test branch', async () => {
  const gh = fakeGitHub({
    'GET /git/ref/heads/main': { object: { sha: 'main1' } },
    'PUT /pulls/4/merge': { sha: 'new1', merged: true },
    'GET /git/commits/new1': { tree: { sha: 't' } },
  });
  const again = await execute(gh, config, { type: 'merge', pr: 4, head: 'h4', base: 'main1', expectTree: 't' }, noop);
  assert.equal(again, true);
  assert.deepEqual(gh.calls.find((c) => c.method === 'PUT').body, { merge_method: 'squash', sha: 'h4' });
  assert.ok(has(gh, 'DELETE', '/git/refs/heads/mq/4'));
  assert.ok(!has(gh, 'POST', '/issues'));
});

test('merge: landed tree differs from tested tree, so the queue pauses itself', async () => {
  const gh = fakeGitHub({
    'GET /git/ref/heads/main': { object: { sha: 'main1' } },
    'PUT /pulls/4/merge': { sha: 'new1' },
    'GET /git/commits/new1': { tree: { sha: 'other' } },
  });
  const again = await execute(gh, config, { type: 'merge', pr: 4, head: 'h4', base: 'main1', expectTree: 't' }, noop);
  assert.equal(again, false);
  const issue = gh.calls.find((c) => c.method === 'POST' && c.path === '/issues');
  assert.deepEqual(issue.body.labels, ['queue:paused']);
});

test('merge: stale head (409) removes the PR instead of crashing', async () => {
  const gh = fakeGitHub({
    'GET /git/ref/heads/main': { object: { sha: 'main1' } },
    'PUT /pulls/4/merge': fail(409, 'Head branch was modified'),
  });
  assert.equal(await execute(gh, config, { type: 'merge', pr: 4, head: 'h4', base: 'main1' }, noop), true);
  assert.match(comments(gh, 4)[0], /Head branch was modified/);
});

test('unexpected API errors are not swallowed', async () => {
  const gh = fakeGitHub({ 'POST /merges': fail(500, 'boom') });
  await assert.rejects(execute(gh, config, { type: 'build', pr: 4, head: 'h4', base: 'main1' }, noop), /boom/);
});

test('rerun calls rerun-failed-jobs', async () => {
  const gh = fakeGitHub();
  await execute(gh, config, { type: 'rerun', pr: 4, runId: 99 }, noop);
  assert.ok(has(gh, 'POST', '/actions/runs/99/rerun-failed-jobs'));
});

test('parseCommand', () => {
  assert.deepEqual(parseCommand('/queue'), { cmd: 'add', rest: '' });
  assert.deepEqual(parseCommand('/queue pause CI is broken\nmore'), { cmd: 'pause', rest: 'CI is broken' });
  assert.equal(parseCommand('please /queue this'), null);
  assert.equal(parseCommand('/queueing'), null);
  assert.deepEqual(parseLandNow('#12 prod is down'), { pr: 12, reason: 'prod is down' });
  assert.equal(parseLandNow('#12'), null);
});

const commentEvent = (body, { login = 'dev', pr = true, issue = 5 } = {}) => ({
  comment: { body, user: { login } },
  issue: { number: issue, ...(pr ? { pull_request: {} } : {}) },
});
const role = (r) => ({ 'GET /collaborators/dev/permission': { role_name: r } });

test('/queue on a PR adds the label for writers', async () => {
  const gh = fakeGitHub(role('write'));
  assert.equal(await handleComment(gh, config, commentEvent('/queue'), noop), true);
  assert.deepEqual(gh.calls.at(-1).body, { labels: ['queue'] });
});

test('/queue is refused for readers', async () => {
  const gh = fakeGitHub(role('read'));
  assert.equal(await handleComment(gh, config, commentEvent('/queue'), noop), false);
  assert.match(comments(gh, 5)[0], /needs write access/);
  assert.ok(!has(gh, 'POST', '/issues/5/labels'));
});

test('/queue pause needs maintain and a reason', async () => {
  let gh = fakeGitHub(role('write'));
  await handleComment(gh, config, commentEvent('/queue pause x'), noop);
  assert.match(comments(gh, 5)[0], /needs maintain/);

  gh = fakeGitHub(role('maintain'));
  await handleComment(gh, config, commentEvent('/queue pause'), noop);
  assert.match(comments(gh, 5)[0], /Usage/);

  gh = fakeGitHub(role('admin'));
  await handleComment(gh, config, commentEvent('/queue pause deploy freeze'), noop);
  const issue = gh.calls.find((c) => c.path === '/issues');
  assert.match(issue.body.body, /@dev: deploy freeze/);
});

test('/queue resume closes pause issues', async () => {
  const gh = fakeGitHub({ ...role('maintain'), 'GET /issues?state=open&labels=queue%3Apaused': [{ number: 9 }] });
  assert.deepEqual(await handleComment(gh, config, commentEvent('/queue resume'), noop), { paused: false });
  assert.ok(gh.calls.some((c) => c.method === 'PATCH' && c.path === '/issues/9' && c.body.state === 'closed'));
});

test('/queue land-now merges without a test, records it on the PR and starts CI on main', async () => {
  const gh = fakeGitHub({
    ...role('maintain'),
    'GET /pulls/12': { state: 'open', title: 'Hotfix', head: { sha: 'h12' } },
    'PUT /pulls/12/merge': { sha: 'n12' },
  });
  await handleComment(gh, config, commentEvent('/queue land-now #12 prod down'), noop);
  assert.deepEqual(gh.calls.find((c) => c.method === 'PUT').body, { merge_method: 'squash', sha: 'h12', commit_title: 'Hotfix (#12)' });
  assert.ok(!has(gh, 'POST', '/issues'), 'no issue');
  assert.deepEqual(gh.calls.find((c) => c.path === '/actions/workflows/ci.yml/dispatches').body, { ref: 'main' });
  assert.match(comments(gh, 12)[0], /Reason: prod down/);
});

test('/queue land-now in dry-run only says what it would do', async () => {
  const gh = fakeGitHub({ ...role('maintain'), 'GET /pulls/12': { state: 'open', head: { sha: 'h12' } } });
  await handleComment(gh, { ...config, mode: 'dry-run' }, commentEvent('/queue land-now #12 x'), noop);
  assert.ok(!gh.calls.some((c) => c.method === 'PUT'));
  assert.match(comments(gh, 5)[0], /would land/);
});

test('unknown command replies with help', async () => {
  const gh = fakeGitHub();
  await handleComment(gh, config, commentEvent('/queue frobnicate'), noop);
  assert.match(comments(gh, 5)[0], /Merge queue commands/);
});

test('audit: pushes by someone other than the App are recorded on the PR and run CI, no issue', async () => {
  const event = {
    after: 'abcdef1234',
    pusher: { name: 'admin1' },
    commits: [{ id: 'bbb2222', message: 'Hotfix (#4)\n\nBypass-reason: prod down' }],
  };
  // Real API shape: no merged_by on this endpoint.
  const gh = fakeGitHub({ 'GET /commits/bbb2222/pulls': [{ number: 4, merged_at: 'x', merge_commit_sha: 'bbb2222' }] });
  const flagged = await audit(gh, config, event, 'admin1', noop);
  assert.deepEqual(flagged.map((c) => c.pr), [4]);
  assert.ok(!has(gh, 'POST', '/issues'), 'no issue');
  assert.match(comments(gh, 4)[0], /@admin1/);
  assert.match(comments(gh, 4)[0], /Bypass-reason: prod down/);
  assert.ok(has(gh, 'POST', '/actions/workflows/ci.yml/dispatches'));
});

test('audit: pushes by the queue App do nothing', async () => {
  const gh = fakeGitHub();
  const event = { after: 'a', pusher: { name: 'mq-app[bot]' }, commits: [{ id: 'a', message: 'm' }] };
  assert.deepEqual(await audit(gh, config, event, 'x'), []);
  assert.equal(gh.calls.length, 0);
});

test('bypassReason', () => {
  assert.equal(bypassReason('x\n\nbypass-reason:  outage '), 'outage');
  assert.equal(bypassReason('x'), null);
});

test('snapshot reads PRs, checks, labels and test branches from the API', async () => {
  const { snapshot } = await import('../snapshot.mjs');
  const repo = { full_name: 'o/r' };
  const gh = fakeGitHub({
    'GET /git/ref/heads/main': { object: { sha: 'main1' } },
    'GET /pulls?state=open&base=main&per_page=100': [
      { number: 4, title: 'Four', draft: false, created_at: '2026-12-01T00:00:00Z', labels: [{ name: 'queue' }],
        head: { sha: 'h4', repo }, base: { repo } },
      { number: 6, title: 'Six', draft: false, created_at: '2026-12-01T00:00:00Z', labels: [{ name: 'bug' }],
        head: { sha: 'h6', repo }, base: { repo } },
    ],
    'GET /issues/4/events?per_page=100': [
      { event: 'labeled', label: { name: 'queue' }, created_at: '2026-12-02T00:00:00Z' },
      { event: 'labeled', label: { name: 'queue' }, created_at: '2026-12-03T00:00:00Z' },
    ],
    'GET /commits/h4/check-runs?per_page=100': [
      { id: 1, name: 'Tests', status: 'completed', conclusion: 'failure', html_url: 'old' },
      { id: 2, name: 'Tests', status: 'completed', conclusion: 'success', html_url: 'new' },
      { id: 3, name: 'Tests Shard 1', status: 'completed', conclusion: 'failure', html_url: 'shard' },
    ],
    'GET /commits/m4/check-runs?per_page=100': [{ id: 9, name: 'Tests', status: 'completed', conclusion: 'success', html_url: 'q' }],
    'GET /compare/main1...h4': { behind_by: 2, ahead_by: 1 },
    'GET /git/commits/h4': { tree: { sha: 'ht4' } },
    'GET /git/matching-refs/heads/mq/': [
      { ref: 'refs/heads/mq/4', object: { sha: 'm4' } },
      { ref: 'refs/heads/mq/junk', object: { sha: 'x' } },
    ],
    'GET /git/commits/m4': { sha: 'm4', tree: { sha: 'mt4' }, parents: [{ sha: 'main1' }, { sha: 'h4' }],
      committer: { date: '2026-12-03T01:00:00Z' } },
    'GET /actions/workflows/ci.yml/runs?branch=mq%2F4&head_sha=m4&per_page=5': { workflow_runs: [
      { id: 77, status: 'completed', conclusion: 'success', run_attempt: 1, html_url: 'r77',
        created_at: 'c', run_started_at: 's' },
    ] },
  });
  const s = await snapshot(gh, config, 123);
  assert.equal(s.mainSha, 'main1');
  assert.equal(s.paused, false);
  assert.equal(s.prs.length, 1);
  assert.deepEqual(s.prs[0], {
    number: 4, title: 'Four', draft: false, fromFork: false, labels: ['queue'], queuedAt: '2026-12-03T00:00:00Z',
    headSha: 'h4', headTree: 'ht4', behindBy: 2, aheadBy: 1, mergeable: undefined, checks: { Tests: { status: 'completed', conclusion: 'success', url: 'new' } }, prCi: null,
  });
  assert.deepEqual(Object.keys(s.tests), ['4']);
  assert.equal(s.tests[4].base, 'main1');
  assert.equal(s.tests[4].head, 'h4');
  assert.equal(s.tests[4].run.id, 77);
  assert.equal(s.tests[4].checks.Tests.conclusion, 'success');
});

test('isPaused ignores a pause issue the list still shows but that is already closed', async () => {
  const { isPaused } = await import('../snapshot.mjs');
  const gh = fakeGitHub({
    'GET /issues?state=open&labels=queue%3Apaused': [{ number: 9 }],
    'GET /issues/9': { number: 9, state: 'closed' },
  });
  assert.equal(await isPaused(gh, config), false);
  const gh2 = fakeGitHub({
    'GET /issues?state=open&labels=queue%3Apaused': [{ number: 9 }],
    'GET /issues/9': { number: 9, state: 'open' },
  });
  assert.equal(await isPaused(gh2, config), true);
});

test('/queue pause reports the new state for the same run', async () => {
  const gh = fakeGitHub(role('admin'));
  assert.deepEqual(await handleComment(gh, config, commentEvent('/queue pause drill'), noop), { paused: true });
});

test('prCiState reads the tested merge commit from the PR run title', async () => {
  const { prCiState } = await import('../snapshot.mjs');
  const merge = 'a'.repeat(40);
  const routes = {
    'GET /actions/workflows/ci.yml/runs?event=pull_request&head_sha=h4&per_page=5': { workflow_runs: [
      { id: 5, status: 'completed', conclusion: 'success', html_url: 'r5', display_title: `Fix (merge ${'b'.repeat(40)}) (merge ${merge})` },
    ] },
    [`GET /git/commits/${merge}`]: { tree: { sha: 'mt' }, parents: [{ sha: 'main1' }, { sha: 'h4' }] },
    'GET /actions/runs/5/jobs?per_page=100': [{ name: 'Tests', status: 'completed', conclusion: 'success', html_url: 'j' }],
  };
  const ci = await prCiState(fakeGitHub(routes), config, 'h4');
  assert.deepEqual(ci, { runId: 5, url: 'r5', base: 'main1', tree: 'mt',
    checks: { Tests: { status: 'completed', conclusion: 'success', url: 'j' } } });

  // A merge commit that is not [main, this head] does not count.
  const other = { ...routes, [`GET /git/commits/${merge}`]: { tree: { sha: 'mt' }, parents: [{ sha: 'main1' }, { sha: 'h9' }] } };
  assert.equal(await prCiState(fakeGitHub(other), config, 'h4'), null);
  // Merge commit gone: no shortcut.
  assert.equal(await prCiState(fakeGitHub({ ...routes, [`GET /git/commits/${merge}`]: fail(404) }), config, 'h4'), null);
  // Latest run failed or still running: no shortcut.
  const red = { ...routes, 'GET /actions/workflows/ci.yml/runs?event=pull_request&head_sha=h4&per_page=5': { workflow_runs: [
    { id: 6, status: 'completed', conclusion: 'failure', display_title: `Fix (merge ${merge})` }] } };
  assert.equal(await prCiState(fakeGitHub(red), config, 'h4'), null);
  // Title without a merge sha (e.g. CI without run-name): no shortcut.
  const plain = { ...routes, 'GET /actions/workflows/ci.yml/runs?event=pull_request&head_sha=h4&per_page=5': { workflow_runs: [
    { id: 5, status: 'completed', conclusion: 'success', display_title: 'Fix' }] } };
  assert.equal(await prCiState(fakeGitHub(plain), config, 'h4'), null);
});

const mainRun = (over = {}) => ({ id: 31, head_branch: 'main', head_sha: 'main1', event: 'workflow_dispatch',
  path: '.github/workflows/ci.yml', conclusion: 'failure', run_attempt: 2, html_url: 'r31', ...over });

test('checkMainRun: red CI on main after a bypass pauses the queue once', async () => {
  const gh = fakeGitHub({ 'GET /git/ref/heads/main': { object: { sha: 'main1' } } });
  assert.deepEqual(await checkMainRun(gh, config, mainRun(), noop), { paused: true });
  const issue = gh.calls.find((c) => c.method === 'POST' && c.path === '/issues');
  assert.deepEqual(issue.body.labels, ['queue:paused']);
  assert.match(issue.body.body, /r31/);
});

test('checkMainRun: first failure is re-run, not paused', async () => {
  const gh = fakeGitHub({ 'GET /git/ref/heads/main': { object: { sha: 'main1' } } });
  assert.equal(await checkMainRun(gh, config, mainRun({ run_attempt: 1 }), noop), null);
  assert.ok(has(gh, 'POST', '/actions/runs/31/rerun-failed-jobs'));
  assert.ok(!has(gh, 'POST', '/issues'));
});

test('checkMainRun: ignores green runs, PR runs, queue branches, old heads and an already paused queue', async () => {
  const routes = { 'GET /git/ref/heads/main': { object: { sha: 'main1' } } };
  for (const run of [mainRun({ conclusion: 'success' }), mainRun({ event: 'pull_request' }), mainRun({ head_branch: 'mq/4' }),
    mainRun({ conclusion: 'cancelled' }), mainRun({ head_sha: 'old' }), mainRun({ path: '.github/workflows/other.yml' })]) {
    const gh = fakeGitHub(routes);
    assert.equal(await checkMainRun(gh, config, run, noop), null);
    assert.ok(!has(gh, 'POST', '/issues'));
  }
  const paused = fakeGitHub({ ...routes, 'GET /issues?state=open&labels=queue%3Apaused': [{ number: 3 }], 'GET /issues/3': { state: 'open' } });
  assert.equal(await checkMainRun(paused, config, mainRun(), noop), null);
  assert.ok(!has(paused, 'POST', '/issues'));
});

test('github client retries GETs on 5xx but never retries writes', async () => {
  const replies = [{ status: 502 }, { status: 503 }, { status: 200, body: { ok: 1 } }];
  let n = 0;
  const fetchImpl = async () => {
    const r = replies[n++];
    return { ok: r.status < 300, status: r.status, statusText: 'x', headers: { get: () => null }, json: async () => r.body ?? {} };
  };
  const gh = github({ token: 't', repo: 'o/r', fetchImpl, retryDelays: [0, 0, 0] });
  assert.deepEqual(await gh.get('/x'), { ok: 1 });
  assert.equal(n, 3);

  n = 0;
  await assert.rejects(gh.req('POST', '/x', {}), /502/);
  assert.equal(n, 1);

  // 404 is an answer, not a blip.
  const notFound = github({ token: 't', repo: 'o/r', retryDelays: [0, 0], fetchImpl: async () => { n++; return { ok: false, status: 404, statusText: 'Not Found', headers: { get: () => null }, json: async () => ({}) }; } });
  n = 0;
  await assert.rejects(notFound.get('/y'), /404/);
  assert.equal(n, 1);
});

test('snapshot classifies each failed attempt of a queue run', async () => {
  const { snapshot } = await import('../snapshot.mjs');
  const repo = { full_name: 'o/r' };
  const gh = fakeGitHub({
    'GET /git/ref/heads/main': { object: { sha: 'main1' } },
    'GET /pulls?state=open&base=main&per_page=100': [{ number: 4, title: 'Four', draft: false, created_at: 'c', labels: [{ name: 'queue' }], head: { sha: 'h4', repo }, base: { repo } }],
    'GET /compare/main1...h4': { behind_by: 0 },
    'GET /git/commits/h4': { tree: { sha: 'ht4' } },
    'GET /git/matching-refs/heads/mq/': [{ ref: 'refs/heads/mq/4', object: { sha: 'm4' } }],
    'GET /git/commits/m4': { sha: 'm4', tree: { sha: 'mt4' }, parents: [{ sha: 'main1' }, { sha: 'h4' }], committer: { date: 'd' } },
    'GET /actions/workflows/ci.yml/runs?branch=mq%2F4&head_sha=m4&per_page=5': { workflow_runs: [
      { id: 77, status: 'completed', conclusion: 'failure', run_attempt: 2, html_url: 'r77', created_at: 'c', run_started_at: 's' }] },
    'GET /actions/runs/77/attempts/1': { conclusion: 'startup_failure' },
    'GET /actions/runs/77/attempts/1/jobs?per_page=100': [],
    'GET /actions/runs/77/attempts/2/jobs?per_page=100': [{ conclusion: 'failure', steps: [{ name: 'Run tests', conclusion: 'failure' }] }],
  });
  const s = await snapshot(gh, config, 1);
  assert.deepEqual(s.tests[4].run.history, ['infra', 'fail']);
});

test('execute: full re-run, dispatch again, pause', async () => {
  const gh = fakeGitHub();
  await execute(gh, config, { type: 'rerun', pr: 4, runId: 9, full: true, reason: 'r' }, noop);
  assert.ok(has(gh, 'POST', '/actions/runs/9/rerun'));
  await execute(gh, config, { type: 'dispatch', pr: 4, reason: 'r' }, noop);
  assert.deepEqual(gh.calls.find((c) => c.path.endsWith('/dispatches')).body, { ref: 'mq/4' });
  await execute(gh, config, { type: 'pause', reason: 'CI never started' }, noop);
  const issue = gh.calls.find((c) => c.path === '/issues');
  assert.deepEqual(issue.body.labels, ['queue:paused']);
  assert.match(issue.body.body, /CI never started/);
});

test('merge: a "not yet" refusal leaves the PR alone for the next run', async () => {
  const gh = fakeGitHub({
    'GET /git/ref/heads/main': { object: { sha: 'main1' } },
    'PUT /pulls/4/merge': fail(405, 'Required status check "Tests" is expected.'),
  });
  assert.equal(await execute(gh, config, { type: 'merge', pr: 4, head: 'h4', base: 'main1' }, noop), false);
  assert.deepEqual(comments(gh, 4), []);
  assert.ok(!gh.calls.some((c) => c.method === 'DELETE'));
});

test('dequeue tells the author before removing the label', async () => {
  const gh = fakeGitHub();
  await execute(gh, config, { type: 'dequeue', pr: 4, reason: 'r' }, noop);
  const order = gh.calls.map((c) => `${c.method} ${c.path}`);
  assert.ok(order.indexOf('POST /issues/4/comments') < order.indexOf('DELETE /issues/4/labels/queue'));
});

test('checkMainRun: a GitHub or runner failure on main is re-run, never paused for', async () => {
  const lost = [{ conclusion: 'failure', steps: [{ name: 'Run tests', conclusion: 'cancelled' }] }];
  const routes = { 'GET /git/ref/heads/main': { object: { sha: 'main1' } } };
  const gh = fakeGitHub({ ...routes, 'GET /actions/runs/31/attempts/2/jobs?per_page=100': lost });
  assert.equal(await checkMainRun(gh, config, mainRun(), noop), null);
  assert.ok(has(gh, 'POST', '/actions/runs/31/rerun'));
  assert.ok(!has(gh, 'POST', '/issues'));
  const spent = fakeGitHub({ ...routes, 'GET /actions/runs/31/attempts/9/jobs?per_page=100': lost });
  assert.equal(await checkMainRun(spent, config, mainRun({ run_attempt: 9 }), noop), null);
  assert.ok(!has(spent, 'POST', '/issues'));
});

test('audit: outside mode on, merging by hand is normal: no comment, no CI', async () => {
  for (const mode of ['off', 'dry-run', 'shadow']) {
    const gh = fakeGitHub();
    const event = { after: 'a', pusher: { name: 'dev' }, commits: [{ id: 'a', message: 'm' }] };
    assert.deepEqual(await audit(gh, { ...config, mode }, event, 'dev', noop), []);
    assert.equal(gh.calls.length, 0, mode);
  }
});

const shadow = { ...config, mode: 'shadow' };

test('shadow: never merges, removes or pauses, even if asked', async () => {
  const gh = fakeGitHub();
  const logs = [];
  for (const a of [
    { type: 'merge', pr: 1, base: 'main1', head: 'h1' },
    { type: 'dequeue', pr: 1, reason: 'x' },
    { type: 'pause', reason: 'x' },
  ]) assert.equal(await execute(gh, shadow, a, (l) => logs.push(l)), false);
  assert.equal(gh.calls.length, 0);
  assert.equal(logs.length, 3);
});

test('shadow: a conflict deletes the test branch and leaves the PR alone', async () => {
  const gh = fakeGitHub({ 'POST /merges': fail(409, 'Merge conflict') });
  await execute(gh, shadow, { type: 'build', pr: 3, head: 'h3', base: 'main1', reason: 'r' }, noop);
  assert.ok(has(gh, 'DELETE', '/git/refs/heads/mq/3'));
  assert.ok(!gh.calls.some((c) => c.path.startsWith('/issues/')), 'no comment, no label change');
  assert.ok(!has(gh, 'POST', '/actions/workflows/ci.yml/dispatches'));
});

test('shadow: build, dispatch and re-run still happen', async () => {
  const gh = fakeGitHub({ 'POST /merges': { sha: 'm3' } });
  await execute(gh, shadow, { type: 'build', pr: 3, head: 'h3', base: 'main1', reason: 'r' }, noop);
  await execute(gh, shadow, { type: 'rerun', pr: 3, runId: 5, reason: 'r' }, noop);
  assert.ok(has(gh, 'POST', '/actions/workflows/ci.yml/dispatches'));
  assert.ok(has(gh, 'POST', '/actions/runs/5/rerun-failed-jobs'));
});

test('shadow: snapshot asks GitHub whether each queued PR merges cleanly', async () => {
  const { snapshot } = await import('../snapshot.mjs');
  const repo = { full_name: 'o/r' };
  const gh = fakeGitHub({
    'GET /git/ref/heads/main': { object: { sha: 'main1' } },
    'GET /pulls?state=open&base=main&per_page=100': [
      { number: 4, title: 'Four', draft: false, created_at: 'c', labels: [{ name: 'queue' }], head: { sha: 'h4', repo }, base: { repo } },
    ],
    'GET /compare/main1...h4': { behind_by: 0, ahead_by: 1 },
    'GET /git/commits/h4': { tree: { sha: 'ht4' } },
    'GET /pulls/4': { mergeable: false },
  });
  const s = await snapshot(gh, shadow, 1);
  assert.equal(s.prs[0].mergeable, false);
});

test('loadConfig refuses an unknown mode', async () => {
  const { loadConfig } = await import('../config.mjs');
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'mq-'));
  writeFileSync(join(dir, 'a.json'), JSON.stringify({ mode: 'shadoww' }));
  writeFileSync(join(dir, 'b.json'), JSON.stringify({ mode: 'shadow' }));
  assert.throws(() => loadConfig(join(dir, 'a.json')), /mode must be one of/);
  assert.equal(loadConfig(join(dir, 'b.json')).mode, 'shadow');
});
