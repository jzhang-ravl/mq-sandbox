// Executor, command and audit tests against a fake GitHub that records calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execute } from '../execute.mjs';
import { control } from '../control.mjs';
import { audit, bypassReason, checkMain, checkMainRun } from '../audit.mjs';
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

test('build: merges main plus the PR on a scratch branch, then points mq/<n> at the finished merge and dispatches CI', async () => {
  const gh = fakeGitHub({
    'PATCH /git/refs/heads/mq/build-4': fail(422, 'Reference does not exist'),
    'PATCH /git/refs/heads/mq/4': fail(422, 'Reference does not exist'),
    'POST /merges': { sha: 'm4' },
  });
  const again = await execute(gh, config, { type: 'build', pr: 4, head: 'h4', base: 'main1', reason: 'r' }, noop);
  assert.equal(again, false);
  const creates = gh.calls.filter((c) => c.path === '/git/refs').map((c) => c.body);
  assert.deepEqual(creates, [{ ref: 'refs/heads/mq/build-4', sha: 'main1' }, { ref: 'refs/heads/mq/4', sha: 'm4' }]);
  const merge = gh.calls.find((c) => c.path === '/merges').body;
  assert.equal(merge.base, 'mq/build-4');
  assert.equal(merge.commit_message, 'mq: test #4 on main\n\nbase main1\nhead h4');
  assert.ok(has(gh, 'DELETE', '/git/refs/heads/mq/build-4'));
  assert.deepEqual(gh.calls.at(-1), { method: 'POST', path: '/actions/workflows/ci.yml/dispatches', body: { ref: 'mq/4' } });
});

test('build: if the merge call fails, mq/<n> is never touched', async () => {
  const gh = fakeGitHub({ 'POST /merges': fail(502, 'Bad gateway') });
  await assert.rejects(execute(gh, config, { type: 'build', pr: 4, head: 'h4', base: 'main1' }, noop));
  assert.ok(!gh.calls.some((c) => c.path === '/git/refs/heads/mq/4'));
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

const refuse = (status, msg) => fakeGitHub({ 'GET /git/ref/heads/main': { object: { sha: 'main1' } }, 'PUT /pulls/4/merge': fail(status, msg) });
const mergeAction = { type: 'merge', pr: 4, head: 'h4', base: 'main1' };

test('merge: GitHub\'s real "not yet" refusals leave the PR alone', async () => {
  for (const [status, msg] of [
    [405, 'Base branch was modified. Review and try the merge again.'],
    [409, 'Head branch was modified. Review and try the merge again.'],
    [405, 'Required status check "Tests" is expected.'],
    [405, 'Pull Request is not mergeable'],
  ]) {
    const gh = refuse(status, msg);
    assert.equal(await execute(gh, config, mergeAction, noop), false, msg);
    assert.equal(comments(gh, 4).length, 0, msg);
    assert.ok(!has(gh, 'POST', '/issues'), msg);
  }
});

test('merge: a refusal the PR causes removes it with the reason', async () => {
  const gh = refuse(405, 'At least 1 approving review is required by reviewers with write access.');
  assert.equal(await execute(gh, config, mergeAction, noop), true);
  assert.match(comments(gh, 4)[0], /approving review/);
});

test('merge: an unknown refusal pauses the queue and leaves the PR alone', async () => {
  const gh = refuse(422, 'Something new and strange');
  assert.equal(await execute(gh, config, mergeAction, noop), false);
  assert.equal(comments(gh, 4).length, 0);
  assert.match(gh.calls.find((c) => c.path === '/issues').body.body, /does not recognise.*Something new/);
});

test('merge: if the landed commit cannot be read back, pause before tidying up', async () => {
  const gh = fakeGitHub({
    'GET /git/ref/heads/main': { object: { sha: 'main1' } },
    'PUT /pulls/4/merge': { sha: 'new1' },
    'GET /git/commits/new1': fail(404, 'Not Found'),
  });
  await assert.rejects(execute(gh, config, { ...mergeAction, expectTree: 't' }, noop));
  assert.match(gh.calls.find((c) => c.path === '/issues').body.body, /could not read it back/);
  assert.ok(!has(gh, 'DELETE', '/git/refs/heads/mq/4'), 'test branch kept as evidence');
});

test('merge: a merged PR gets a green "Merge queue" check', async () => {
  const gh = fakeGitHub({
    'GET /git/ref/heads/main': { object: { sha: 'main1' } },
    'PUT /pulls/4/merge': { sha: 'new1' },
    'GET /git/commits/new1': { tree: { sha: 't' } },
  });
  await execute(gh, config, { ...mergeAction, expectTree: 't', via: 'v' }, noop);
  const check = gh.calls.find((c) => c.path === '/check-runs').body;
  assert.equal(check.name, 'Merge queue');
  assert.equal(check.head_sha, 'h4');
  assert.equal(check.conclusion, 'success');
});

test('dequeue for a pushed head re-reads the PR first, in case the list was behind', async () => {
  let gh = fakeGitHub({ 'GET /pulls/4': { head: { sha: 'h4' } } });
  assert.equal(await execute(gh, config, { type: 'dequeue', pr: 4, head: 'old', testHead: 'h4', reason: 'r' }, noop), false);
  assert.equal(comments(gh, 4).length, 0);
  gh = fakeGitHub({ 'GET /pulls/4': { head: { sha: 'h5' } } });
  assert.equal(await execute(gh, config, { type: 'dequeue', pr: 4, head: 'h5', testHead: 'h4', reason: 'r' }, noop), true);
  assert.equal(comments(gh, 4).length, 1);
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

const role = (r) => ({ 'GET /collaborators/dev/permission': { role_name: r } });
const run_ = (gh, input, cfg = config) => control(gh, cfg, { actor: 'dev', ...input }, noop);

test('control: actions need the right access and a reason', async () => {
  await assert.rejects(run_(fakeGitHub(role('write')), { action: 'pause', reason: 'x' }), /needs maintain/);
  await assert.rejects(run_(fakeGitHub(role('maintain')), { action: 'pause' }), /needs a reason/);
  await assert.rejects(run_(fakeGitHub(role('maintain')), { action: 'land-now', pr: '12' }), /needs a reason/);
  await assert.rejects(run_(fakeGitHub(role('maintain')), { action: 'frobnicate' }), /Unknown action/);
  await assert.rejects(run_(fakeGitHub({}), { action: 'status' }), /none access/);
});

test('control: a failed permission lookup is an error, not "no access"', async () => {
  const gh = fakeGitHub({ 'GET /collaborators/dev/permission': fail(502, 'Bad gateway') });
  await assert.rejects(run_(gh, { action: 'status' }), /502/);
});

test('control: pause opens the pause issue', async () => {
  const gh = fakeGitHub(role('admin'));
  await run_(gh, { action: 'pause', reason: 'deploy freeze' });
  assert.match(gh.calls.find((c) => c.path === '/issues').body.body, /@dev: deploy freeze/);
});

test('control: resume closes pause issues and wakes the queue', async () => {
  const gh = fakeGitHub({ ...role('maintain'), 'GET /issues?state=open&labels=queue%3Apaused': [{ number: 9 }] });
  await run_(gh, { action: 'resume' });
  assert.ok(gh.calls.some((c) => c.method === 'PATCH' && c.path === '/issues/9' && c.body.state === 'closed'));
  assert.ok(has(gh, 'POST', '/actions/workflows/merge-queue.yml/dispatches'));
});

test('control: land-now merges without a test, records it on the PR and starts CI on main', async () => {
  const gh = fakeGitHub({
    ...role('maintain'),
    'GET /pulls/12': { state: 'open', title: 'Hotfix', head: { sha: 'h12' }, base: { ref: 'main' } },
    'PUT /pulls/12/merge': { sha: 'n12' },
    'POST /issues': { number: 77 },
  });
  await run_(gh, { action: 'land-now', pr: '#12', reason: 'prod down' });
  assert.deepEqual(gh.calls.find((c) => c.method === 'PUT').body, { merge_method: 'squash', sha: 'h12', commit_title: 'Hotfix (#12)' });
  const order = gh.calls.map((c) => `${c.method} ${c.path}`);
  assert.ok(order.indexOf('POST /issues') < order.indexOf('PUT /pulls/12/merge'), 'queue paused before merging');
  assert.ok(order.indexOf('PATCH /issues/77') > order.indexOf('PUT /pulls/12/merge'), 'and resumed after');
  assert.deepEqual(gh.calls.find((c) => c.path === '/actions/workflows/ci.yml/dispatches').body, { ref: 'main' });
  assert.match(comments(gh, 12)[0], /Reason: prod down/);
});

test('control: land-now in dry-run only says what it would do', async () => {
  const gh = fakeGitHub({ ...role('maintain'), 'GET /pulls/12': { state: 'open', head: { sha: 'h12' }, base: { ref: 'main' } } });
  await run_(gh, { action: 'land-now', pr: '12', reason: 'x' }, { ...config, mode: 'dry-run' });
  assert.ok(!gh.calls.some((c) => c.method === 'PUT'));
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
    'GET /git/commits/m4': { message: 'mq: test #4 on main\n\nbase main1\nhead h4', sha: 'm4', tree: { sha: 'mt4' }, parents: [{ sha: 'main1' }, { sha: 'h4' }],
      committer: { date: '2026-12-03T01:00:00Z' } },
    'GET /actions/workflows/ci.yml/runs?branch=mq%2F4&event=workflow_dispatch&head_sha=m4&per_page=5': { workflow_runs: [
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
    headSha: 'h4', headTree: 'ht4', behindBy: 2, checks: { Tests: { status: 'completed', conclusion: 'success', url: 'new' } }, prCi: null, statusCheck: null,
  });
  assert.deepEqual(Object.keys(s.tests), ['4']);
  assert.equal(s.tests[4].base, 'main1');
  assert.equal(s.tests[4].head, 'h4');
  assert.equal(s.tests[4].run.id, 77);
  assert.equal(s.tests[4].checks.Tests.conclusion, 'success');
});

const bot = { login: 'mq-app[bot]' };
test('pause state: the newest App-made pause issue decides; a lagging list is re-checked', async () => {
  const { pauseState } = await import('../snapshot.mjs');
  const list = (issues, fresh) => fakeGitHub({ 'GET /issues?state=all&labels=queue%3Apaused&sort=created&direction=desc&per_page=20': issues, 'GET /issues/9': fresh });
  assert.deepEqual(await pauseState(list([{ number: 9, user: bot }], { state: 'closed', closed_by: bot }), config), { paused: false });
  assert.deepEqual(await pauseState(list([{ number: 9, user: bot }], { state: 'open' }), config), { paused: true });
});

test('pause state: a queue:paused label on anyone else\'s issue does nothing', async () => {
  const { pauseState } = await import('../snapshot.mjs');
  const gh = fakeGitHub({ 'GET /issues?state=all&labels=queue%3Apaused&sort=created&direction=desc&per_page=20': [{ number: 9, user: { login: 'dev' } }] });
  assert.deepEqual(await pauseState(gh, config), { paused: false });
});

test('pause state: an App pause issue closed by a person still pauses, and is reopened', async () => {
  const { pauseState } = await import('../snapshot.mjs');
  const gh = fakeGitHub({ 'GET /issues?state=all&labels=queue%3Apaused&sort=created&direction=desc&per_page=20': [{ number: 9, user: bot }], 'GET /issues/9': { state: 'closed', closed_by: { login: 'dev' } } });
  assert.deepEqual(await pauseState(gh, config), { paused: true, reopen: 9 });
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

const redJobs = (attempt) => ({ [`GET /actions/runs/31/attempts/${attempt}/jobs?per_page=100`]: [{ conclusion: 'failure', steps: [{ name: 'Run tests', conclusion: 'failure' }] }] });

test('checkMainRun: red CI on main after a bypass pauses the queue once', async () => {
  const gh = fakeGitHub({ 'GET /git/ref/heads/main': { object: { sha: 'main1' } }, ...redJobs(2) });
  assert.deepEqual(await checkMainRun(gh, config, mainRun(), noop), { paused: true });
  const issue = gh.calls.find((c) => c.method === 'POST' && c.path === '/issues');
  assert.deepEqual(issue.body.labels, ['queue:paused']);
  assert.match(issue.body.body, /r31/);
});

test('checkMainRun: first failure is re-run, not paused', async () => {
  const gh = fakeGitHub({ 'GET /git/ref/heads/main': { object: { sha: 'main1' } }, ...redJobs(1) });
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
  const paused = fakeGitHub({ ...routes, ...redJobs(2), 'GET /issues?state=all&labels=queue%3Apaused&sort=created&direction=desc&per_page=20': [{ number: 3, user: bot }], 'GET /issues/3': { state: 'open' } });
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
    'GET /git/commits/m4': { message: 'mq: test #4 on main\n\nbase main1\nhead h4', sha: 'm4', tree: { sha: 'mt4' }, parents: [{ sha: 'main1' }, { sha: 'h4' }], committer: { date: 'd' } },
    'GET /actions/workflows/ci.yml/runs?branch=mq%2F4&event=workflow_dispatch&head_sha=m4&per_page=5': { workflow_runs: [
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
  for (const mode of ['off', 'dry-run']) {
    const gh = fakeGitHub();
    const event = { after: 'a', pusher: { name: 'dev' }, commits: [{ id: 'a', message: 'm' }] };
    assert.deepEqual(await audit(gh, { ...config, mode }, event, 'dev', noop), []);
    assert.equal(gh.calls.length, 0, mode);
  }
});

test('loadConfig refuses an unknown mode', async () => {
  const { loadConfig } = await import('../config.mjs');
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'mq-'));
  writeFileSync(join(dir, 'a.json'), JSON.stringify({ mode: 'shadow' }));
  writeFileSync(join(dir, 'b.json'), JSON.stringify({ mode: 'dry-run' }));
  assert.throws(() => loadConfig(join(dir, 'a.json')), /mode must be one of/);
  assert.equal(loadConfig(join(dir, 'b.json')).mode, 'dry-run');
});

test('snapshot: a two-parent commit on mq/<n> without the queue\'s message is treated as half-built', async () => {
  const { snapshot } = await import('../snapshot.mjs');
  const gh = fakeGitHub({
    'GET /git/ref/heads/main': { object: { sha: 'main1' } },
    'GET /git/matching-refs/heads/mq/': [{ ref: 'refs/heads/mq/4', object: { sha: 'x4' } }],
    // e.g. main's own tip (a merge commit) after a build stopped half way, or a hand-pushed commit
    'GET /git/commits/x4': { sha: 'x4', message: 'Merge pull request #3', parents: [{ sha: 'a' }, { sha: 'b' }], tree: { sha: 't' }, committer: { date: 'd' } },
  });
  const s = await snapshot(gh, config, 1);
  assert.deepEqual(s.tests[4], { pr: 4, incomplete: true });
});

test('snapshot: reads the queue\'s own "Merge queue" check on each PR, ignoring look-alikes', async () => {
  const { snapshot } = await import('../snapshot.mjs');
  const repo = { full_name: 'o/r' };
  const gh = fakeGitHub({
    'GET /git/ref/heads/main': { object: { sha: 'main1' } },
    'GET /pulls?state=open&base=main&per_page=100': [
      { number: 4, title: 'Four', draft: false, created_at: 'c', labels: [{ name: 'queue' }], head: { sha: 'h4', repo }, base: { repo } },
    ],
    'GET /commits/h4/check-runs?per_page=100': [
      { id: 5, name: 'Merge queue', app: { slug: 'someone-else' }, status: 'completed', output: { title: 'fake' } },
      { id: 3, name: 'Merge queue', app: { slug: 'mq-app' }, status: 'queued', output: { title: '2nd of 2 in line' } },
    ],
    'GET /compare/main1...h4': { behind_by: 0 },
    'GET /git/commits/h4': { tree: { sha: 'ht4' } },
  });
  const s = await snapshot(gh, config, 1);
  assert.deepEqual(s.prs[0].statusCheck, { id: 3, status: 'queued', conclusion: undefined, title: '2nd of 2 in line', summary: null });
});

test('checkMain: finds the CI run on the current main without needing the event', async () => {
  const gh = fakeGitHub({
    'GET /git/ref/heads/main': { object: { sha: 'main1' } },
    'GET /actions/workflows/ci.yml/runs?branch=main&event=workflow_dispatch&head_sha=main1&per_page=1': { workflow_runs: [
      { id: 31, head_branch: 'main', head_sha: 'main1', event: 'workflow_dispatch', path: '.github/workflows/ci.yml',
        status: 'completed', conclusion: 'failure', run_attempt: 2, html_url: 'r31' },
    ] },
    'GET /actions/runs/31/attempts/2/jobs?per_page=100': [{ conclusion: 'failure', steps: [{ name: 'Run tests', conclusion: 'failure' }] }],
  });
  assert.deepEqual(await checkMain(gh, config, noop), { paused: true });
});

test('checkMain: does not pause again for a run someone already resumed from', async () => {
  const gh = fakeGitHub({
    'GET /git/ref/heads/main': { object: { sha: 'main1' } },
    'GET /actions/workflows/ci.yml/runs?branch=main&event=workflow_dispatch&head_sha=main1&per_page=1': { workflow_runs: [
      { id: 31, head_branch: 'main', head_sha: 'main1', event: 'workflow_dispatch', path: '.github/workflows/ci.yml',
        status: 'completed', conclusion: 'failure', run_attempt: 2, html_url: 'https://x/runs/31' },
    ] },
    'GET /actions/runs/31/attempts/2/jobs?per_page=100': [{ conclusion: 'failure', steps: [{ name: 'Run tests', conclusion: 'failure' }] }],
    'GET /issues?state=closed&labels=queue%3Apaused&per_page=20': [{ number: 8, body: 'CI failed (https://x/runs/31)' }],
  });
  assert.equal(await checkMain(gh, config, noop), null);
  assert.ok(!has(gh, 'POST', '/issues'));
});

test('pauseIfStuck: pauses after repeated failed queue runs, only in mode on', async () => {
  const { pauseIfStuck } = await import('../execute.mjs');
  const { setClock } = await import('../execute.mjs');
  setClock(() => Date.parse('2026-12-15T12:00:00Z'));
  const runs = (c, oldest = '2026-12-15T11:30:00Z') => ({ 'GET /actions/workflows/merge-queue.yml/runs?branch=main&status=completed&per_page=3':
    { workflow_runs: c.map((conclusion, i) => ({ conclusion, created_at: i === c.length - 1 ? oldest : '2026-12-15T11:55:00Z' })) } });
  let gh = fakeGitHub(runs(['failure', 'failure', 'failure']));
  assert.equal(await pauseIfStuck(gh, config, 'merge-queue.yml', new Error('403 Resource not accessible'), noop), true);
  assert.match(gh.calls.find((c) => c.path === '/issues').body.body, /403 Resource not accessible/);
  gh = fakeGitHub(runs(['failure', 'success', 'failure']));
  assert.equal(await pauseIfStuck(gh, config, 'merge-queue.yml', new Error('x'), noop), false);
  gh = fakeGitHub(runs(['failure', 'failure', 'failure']));
  assert.equal(await pauseIfStuck(gh, { ...config, mode: 'dry-run' }, 'merge-queue.yml', new Error('x'), noop), false);
  gh = fakeGitHub(runs(['failure', 'failure', 'failure'], '2026-12-15T11:50:00Z'));
  assert.equal(await pauseIfStuck(gh, config, 'merge-queue.yml', new Error('x'), noop), false, 'a 10-minute blip is not stuck');
  setClock(() => Date.now());
});

test('status checks: written only when they change; a completed one is replaced, not reopened', async () => {
  const { syncStatusChecks } = await import('../status.mjs');
  const gh = fakeGitHub();
  await syncStatusChecks(gh, config, {
    1: { sha: 'h1', status: 'queued', title: '2nd of 3 in line', current: { id: 7, status: 'queued', title: '2nd of 3 in line' } },
    2: { sha: 'h2', status: 'queued', title: '3rd of 3 in line', current: { id: 8, status: 'queued', title: '2nd of 3 in line' } },
    3: { sha: 'h3', status: 'in_progress', title: 'Testing with the latest main', current: { id: 9, status: 'completed', title: 'Removed from the merge queue' } },
  }, noop);
  assert.deepEqual(gh.calls.map((c) => `${c.method} ${c.path}`), ['PATCH /check-runs/8', 'POST /check-runs']);
});

test('status checks: a failed write is logged, never fatal', async () => {
  const { setStatusCheck } = await import('../status.mjs');
  const logs = [];
  const gh = fakeGitHub({ 'POST /check-runs': fail(403, 'Resource not accessible') });
  await setStatusCheck(gh, config, 'h1', { status: 'queued', title: 't' }, (l) => logs.push(l));
  assert.match(logs[0], /could not update/);
});

test('status checks: a PR that left the queue by hand has its open check closed', async () => {
  const { clearStatusChecks } = await import('../status.mjs');
  const gh = fakeGitHub({
    'GET /commits/h7/check-runs?check_name=Merge%20queue&filter=latest': { check_runs: [{ id: 70, name: 'Merge queue', app: { slug: 'mq-app' }, status: 'queued' }] },
  });
  await clearStatusChecks(gh, config, [{ number: 7, head: { sha: 'h7' } }, { number: 8, head: { sha: 'h8' } }], new Set([8]), noop);
  const patch = gh.calls.find((c) => c.method === 'PATCH');
  assert.equal(patch.path, '/check-runs/70');
  assert.equal(patch.body.conclusion, 'neutral');
  assert.ok(!gh.calls.some((c) => c.path.includes('/h8/')));
});

test('merge: a "not yet" refusal that lasts past the limit pauses, keeping the PR', async () => {
  const { setClock } = await import('../execute.mjs');
  setClock(() => Date.parse('2026-12-15T12:00:00Z'));
  const msg = 'Required status check "Deploy preview" is expected.';
  let gh = refuse(405, msg);
  await execute(gh, config, { ...mergeAction, statusCheck: { id: 5, status: 'in_progress', summary: 'Refused since 2026-12-15T11:50:00Z: x' } }, noop);
  const patch = gh.calls.find((c) => c.path === '/check-runs/5');
  assert.match(patch.body.output.summary, /^Refused since 2026-12-15T11:50:00Z/, 'keeps the first refusal time');
  assert.ok(!has(gh, 'POST', '/issues'));
  gh = refuse(405, msg);
  await execute(gh, config, { ...mergeAction, statusCheck: { id: 5, status: 'in_progress', summary: 'Refused since 2026-12-15T11:30:00Z: x' } }, noop);
  assert.match(gh.calls.find((c) => c.path === '/issues').body.body, /refused to merge #4 for 30 minutes/);
  assert.equal(comments(gh, 4).length, 0);
  setClock(() => Date.now());
});

test('rerun: "already running" is ignored, a missing permission is not', async () => {
  let gh = fakeGitHub({ 'POST /actions/runs/9/rerun': fail(403, 'This workflow is already running') });
  await execute(gh, config, { type: 'rerun', pr: 4, runId: 9, full: true }, noop);
  gh = fakeGitHub({ 'POST /actions/runs/9/rerun': fail(403, 'Resource not accessible by integration') });
  await assert.rejects(execute(gh, config, { type: 'rerun', pr: 4, runId: 9, full: true }, noop));
});

test('control: land-now refuses PRs to other branches and odd PR numbers', async () => {
  const gh = fakeGitHub({ ...role('maintain'), 'GET /pulls/12': { state: 'open', head: { sha: 'h12' }, base: { ref: 'release' } } });
  await assert.rejects(run_(gh, { action: 'land-now', pr: '12', reason: 'x' }), /targets release/);
  await assert.rejects(run_(fakeGitHub(role('maintain')), { action: 'land-now', pr: '0x1F', reason: 'x' }), /PR number/);
});

test('control: land-now closes the PR\'s open Merge queue check', async () => {
  const gh = fakeGitHub({
    ...role('maintain'),
    'GET /pulls/12': { state: 'open', title: 'T', head: { sha: 'h12' }, base: { ref: 'main' } },
    'PUT /pulls/12/merge': { sha: 'n12' },
    'GET /commits/h12/check-runs?check_name=Merge%20queue&filter=latest': { check_runs: [{ id: 44, name: 'Merge queue', app: { slug: 'mq-app' }, status: 'queued' }] },
  });
  await run_(gh, { action: 'land-now', pr: '12', reason: 'prod down' });
  const patch = gh.calls.find((c) => c.path === '/check-runs/44');
  assert.equal(patch.body.conclusion, 'success');
});

test('control: land-now waits for a running queue run, and still resumes if the merge fails', async () => {
  const { ControlTiming } = await import('../timing.mjs');
  const saved = { ...ControlTiming };
  Object.assign(ControlTiming, { pollMs: 1, maxWaitMs: 3, sleep: async () => {} });
  let polls = 0;
  const gh = fakeGitHub({
    ...role('maintain'),
    'GET /pulls/12': { state: 'open', title: 'T', head: { sha: 'h12' }, base: { ref: 'main' } },
    'POST /issues': { number: 77 },
    'GET /actions/workflows/merge-queue.yml/runs?status=in_progress&per_page=5': () => ({ workflow_runs: polls++ < 2 ? [{ id: 1 }] : [] }),
    'PUT /pulls/12/merge': fail(405, 'Base branch was modified'),
  });
  await assert.rejects(run_(gh, { action: 'land-now', pr: '12', reason: 'x' }));
  assert.equal(polls, 3);
  assert.ok(gh.calls.some((c) => c.method === 'PATCH' && c.path === '/issues/77' && c.body.state === 'closed'), 'resumed');
  Object.assign(ControlTiming, saved);
});

test('control: land-now gives up, merging nothing, if the queue run never finishes', async () => {
  const { ControlTiming } = await import('../timing.mjs');
  const saved = { ...ControlTiming };
  Object.assign(ControlTiming, { pollMs: 1, maxWaitMs: 3, sleep: async () => {} });
  const gh = fakeGitHub({
    ...role('maintain'),
    'GET /pulls/12': { state: 'open', title: 'T', head: { sha: 'h12' }, base: { ref: 'main' } },
    'POST /issues': { number: 77 },
    'GET /actions/workflows/merge-queue.yml/runs?status=in_progress&per_page=5': { workflow_runs: [{ id: 1 }] },
  });
  await assert.rejects(run_(gh, { action: 'land-now', pr: '12', reason: 'x' }), /still running/);
  assert.ok(!gh.calls.some((c) => c.method === 'PUT'));
  Object.assign(ControlTiming, saved);
});

test('build: a 409 that is not a merge conflict (a ruleset) pauses, keeping the PR', async () => {
  const gh = fakeGitHub({ 'POST /merges': fail(409, 'Repository rule violations found') });
  assert.equal(await execute(gh, config, { type: 'build', pr: 4, head: 'h4', base: 'main1' }, noop), false);
  assert.equal(comments(gh, 4).length, 0);
  assert.match(gh.calls.find((c) => c.path === '/issues').body.body, /rule violations/);
});

test('reopen: a pause issue closed by hand is reopened with an explanation', async () => {
  const gh = fakeGitHub();
  await execute(gh, config, { type: 'reopen', issue: 64 }, noop);
  assert.ok(gh.calls.some((c) => c.method === 'PATCH' && c.path === '/issues/64' && c.body.state === 'open'));
  assert.match(comments(gh, 64)[0], /Merge queue control/);
});

test('merge refusal timer survives the status sync between runs', async () => {
  const { setClock } = await import('../execute.mjs');
  const { decide } = await import('../decide.mjs');
  const { queueStatus, syncStatusChecks } = await import('../status.mjs');
  setClock(() => Date.parse('2026-12-15T12:00:00Z'));
  // The PR is up to date and green, so the queue wants to merge it; its check holds an earlier refusal.
  const check = { id: 5, status: 'in_progress', title: 'Up next: GitHub refused the merge for now, retrying', summary: 'Refused since 2026-12-15T11:30:00Z: x' };
  const s = { config: { ...config, labels: { queue: 'queue', hotfix: 'queue:hotfix', paused: 'queue:paused' } }, now: Date.parse('2026-12-15T12:00:00Z'), paused: false, mainSha: 'main1', tests: {},
    prs: [{ number: 4, title: 'T', draft: false, labels: ['queue'], queuedAt: 'a', headSha: 'h4', headTree: 't4', behindBy: 0,
      checks: { Tests: { status: 'completed', conclusion: 'success' } }, statusCheck: check }] };
  const actions = decide(s);
  assert.equal(actions[0].type, 'merge');
  const gh = refuse(405, 'Required status check "Deploy" is expected.');
  const checks = await syncStatusChecks(gh, config, queueStatus(s, actions), noop);
  assert.ok(!gh.calls.some((c) => c.path === '/check-runs/5'), 'sync leaves the refusal check alone');
  await execute(gh, config, { ...actions[0], statusCheck: checks[4] }, noop);
  assert.match(gh.calls.find((c) => c.path === '/issues').body.body, /for 30 minutes/);
  setClock(() => Date.now());
});

test('github client retries a GET on a 403 rate limit, never on another 403', async () => {
  let calls = 0;
  const reply = (status, message) => ({ ok: status < 400, status, statusText: '', headers: { get: () => null }, json: async () => (status < 400 ? { ok: 1 } : { message }) });
  let gh = github({ token: 't', repo: 'o/r', retryDelays: [0, 0], fetchImpl: async () => (calls++ === 0 ? reply(403, 'API rate limit exceeded') : reply(200)) });
  assert.deepEqual(await gh.get('/x'), { ok: 1 });
  calls = 0;
  gh = github({ token: 't', repo: 'o/r', retryDelays: [0, 0], fetchImpl: async () => { calls++; return reply(403, 'Resource not accessible by integration'); } });
  await assert.rejects(gh.get('/x'));
  assert.equal(calls, 1);
});

test('land-now and the audit start CI on main with the pinned dispatch inputs', async () => {
  const cfg = { ...config, ciDispatchInputs: { skip_all: 'false' } };
  const gh = fakeGitHub({ 'GET /commits/a1/pulls': [] });
  await audit(gh, cfg, { after: 'a1', pusher: { name: 'dev' }, commits: [{ id: 'a1', message: 'm' }] }, 'dev', noop);
  assert.deepEqual(gh.calls.find((c) => c.path.endsWith('/dispatches')).body, { ref: 'main', inputs: { skip_all: 'false' } });
});
