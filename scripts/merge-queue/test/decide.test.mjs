import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, queueRunVerdict } from '../decide.mjs';

const config = {
  mode: 'on',
  baseBranch: 'main',
  labels: { queue: 'queue', hotfix: 'queue:hotfix', paused: 'queue:paused', bypass: 'queue-bypass' },
  requiredChecks: ['Tests'],
  ciTimeoutMinutes: 20,
  flakeRetries: 1,
};
const NOW = Date.parse('2026-12-15T12:00:00Z');
const ago = (min) => new Date(NOW - min * 60000).toISOString();
const green = { Tests: { status: 'completed', conclusion: 'success', url: 'u' } };

const pr = (number, over = {}) => ({
  number, title: `PR ${number}`, draft: false, labels: ['queue'], queuedAt: ago(60 - number),
  headSha: `h${number}`, headTree: `ht${number}`, behindBy: 3, checks: green, ...over,
});
const testFor = (n, over = {}) => ({
  pr: n, sha: `m${n}`, base: 'main1', head: `h${n}`, tree: `mt${n}`, createdAt: ago(2), run: null, checks: green, ...over,
});
const run = (over = {}) => ({ id: 99, status: 'in_progress', conclusion: null, attempt: 1, url: 'run', createdAt: ago(2), startedAt: ago(2), ...over });
const snap = (over = {}) => ({ config, now: NOW, paused: false, mainSha: 'main1', prs: [], tests: {}, ...over });
const types = (actions) => actions.map((a) => a.type);

test('empty queue is idle', () => {
  assert.deepEqual(decide(snap()), [{ type: 'idle', reason: 'queue empty' }]);
});

test('mode off does nothing', () => {
  assert.deepEqual(types(decide(snap({ config: { ...config, mode: 'off' }, prs: [pr(1)] }))), ['idle']);
});

test('paused queue only cleans up', () => {
  const a = decide(snap({ paused: true, prs: [pr(1)], tests: { 7: testFor(7) } }));
  assert.deepEqual(a, [{ type: 'cleanup', pr: 7 }, { type: 'idle', reason: 'paused' }]);
});

test('PR behind main is built and tested', () => {
  const [a] = decide(snap({ prs: [pr(1)] }));
  assert.equal(a.type, 'build');
  assert.equal(a.base, 'main1');
  assert.equal(a.head, 'h1');
});

test('PR up to date with main and green merges straight away, expecting its own tree', () => {
  const [a] = decide(snap({ prs: [pr(1, { behindBy: 0 })] }));
  assert.equal(a.type, 'merge');
  assert.equal(a.expectTree, 'ht1');
});

test('oldest label goes first', () => {
  const [a] = decide(snap({ prs: [pr(2, { queuedAt: ago(5) }), pr(1, { queuedAt: ago(1) })] }));
  assert.equal(a.pr, 2);
});

test('hotfix jumps the line', () => {
  const [a] = decide(snap({ prs: [pr(1), pr(2, { labels: ['queue:hotfix'] })] }));
  assert.equal(a.pr, 2);
});

test('hotfix does not interrupt a test in progress', () => {
  const s = snap({ prs: [pr(1), pr(2, { labels: ['queue:hotfix'] })], tests: { 1: testFor(1, { run: run() }) } });
  assert.deepEqual(decide(s), [{ type: 'idle', reason: 'testing #1' }]);
});

test('drafts and unlabelled PRs are ignored', () => {
  const s = snap({ prs: [pr(1, { draft: true }), pr(2, { labels: [] })] });
  assert.deepEqual(decide(s), [{ type: 'idle', reason: 'queue empty' }]);
});

test('PR with pending checks waits and the next ready PR goes', () => {
  const [a] = decide(snap({ prs: [pr(1, { checks: {} }), pr(2)] }));
  assert.equal(a.type, 'build');
  assert.equal(a.pr, 2);
});

test('only pending PRs means waiting', () => {
  assert.deepEqual(decide(snap({ prs: [pr(1, { checks: {} })] })), [{ type: 'idle', reason: 'waiting for PR checks' }]);
});

test('PR with a failing required check keeps its label and is skipped; the next one goes', () => {
  const failing = { Tests: { status: 'completed', conclusion: 'failure', url: 'fail-url' } };
  const a = decide(snap({ prs: [pr(1, { checks: failing }), pr(2)] }));
  assert.deepEqual(types(a), ['build']);
  assert.equal(a[0].pr, 2);
  assert.deepEqual(decide(snap({ prs: [pr(1, { checks: failing })] })), [{ type: 'idle', reason: 'every queued PR has failing checks' }]);
});

test('a PR under test whose own checks turn red: test branch dropped, PR keeps its label, line moves on', () => {
  const failing = { Tests: { status: 'completed', conclusion: 'failure', url: 'f' } };
  const a = decide(snap({ prs: [pr(1, { checks: failing }), pr(2)], tests: { 1: testFor(1, { run: run() }) } }));
  assert.deepEqual(a.map((x) => [x.type, x.pr]), [['cleanup', 1], ['build', 2]]);
});

test('author pushes during a test: removed', () => {
  const a = decide(snap({ prs: [pr(1, { headSha: 'h1-new' })], tests: { 1: testFor(1, { run: run() }) } }));
  assert.equal(a[0].type, 'dequeue');
  assert.match(a[0].reason, /new commits/);
});

test('main moved during the test: test again on new main', () => {
  const [a] = decide(snap({ mainSha: 'main2', prs: [pr(1)], tests: { 1: testFor(1, { run: run({ status: 'completed', conclusion: 'success' }) }) } }));
  assert.equal(a.type, 'build');
  assert.equal(a.base, 'main2');
  assert.match(a.reason, /main moved/);
});

test('green queue CI merges, expecting the tested tree', () => {
  const [a] = decide(snap({ prs: [pr(1)], tests: { 1: testFor(1, { run: run({ status: 'completed', conclusion: 'success' }) }) } }));
  assert.deepEqual(a, { type: 'merge', pr: 1, title: 'PR 1', head: 'h1', base: 'main1', expectTree: 'mt1', via: 'queue CI passed' });
});

test('first red run is re-run once', () => {
  const [a] = decide(snap({ prs: [pr(1)], tests: { 1: testFor(1, { run: run({ status: 'completed', conclusion: 'failure' }) }) } }));
  assert.equal(a.type, 'rerun');
  assert.equal(a.runId, 99);
  assert.ok(!a.full, 'a test failure re-runs only the failed jobs');
});

test('red again after the re-run: removed with the run link', () => {
  const t = testFor(1, { run: run({ status: 'completed', conclusion: 'failure', attempt: 2 }) });
  const [a] = decide(snap({ prs: [pr(1)], tests: { 1: t } }));
  assert.equal(a.type, 'dequeue');
  assert.equal(a.url, 'run');
  assert.match(a.reason, /2 attempts/);
});

test('cancelled run counts as a failure', () => {
  const [a] = decide(snap({ prs: [pr(1)], tests: { 1: testFor(1, { run: run({ status: 'completed', conclusion: 'cancelled' }) }) } }));
  assert.equal(a.type, 'rerun');
});

test('CI that never starts: wait, dispatch again, then pause (never remove the PR)', () => {
  const at = (min, over = {}) => decide(snap({ prs: [pr(1)], tests: { 1: testFor(1, { createdAt: ago(min) }) }, ...over }))[0];
  assert.equal(at(2).type, 'idle');
  assert.equal(at(8).type, 'dispatch');
  assert.equal(at(25).type, 'pause');
});

test('CI running past the timeout is cancelled, never removed (it is re-run as an infra failure)', () => {
  const t = testFor(1, { run: run({ startedAt: ago(25) }) });
  assert.deepEqual(types(decide(snap({ prs: [pr(1)], tests: { 1: t } }))), ['cancel', 'idle']);
  const after = testFor(1, { run: run({ status: 'completed', conclusion: 'cancelled', history: ['infra'] }) });
  assert.equal(decide(snap({ prs: [pr(1)], tests: { 1: after } }))[0].full, true);
});

test('timeout counts from the latest attempt, so a re-run gets its full time', () => {
  const t = testFor(1, { run: run({ createdAt: ago(30), startedAt: ago(3), attempt: 2 }) });
  assert.deepEqual(decide(snap({ prs: [pr(1)], tests: { 1: t } })), [{ type: 'idle', reason: 'testing #1' }]);
});

test('test branch of a PR that left the queue is cleaned up', () => {
  const a = decide(snap({ prs: [pr(1, { behindBy: 0 })], tests: { 5: testFor(5) } }));
  assert.deepEqual(types(a), ['cleanup', 'merge']);
});

test('half-built test branch is rebuilt, not treated as an author push', () => {
  const [a] = decide(snap({ prs: [pr(1)], tests: { 1: { pr: 1, incomplete: true } } }));
  assert.equal(a.type, 'build');
});

test('neutral and skipped checks count as passing', () => {
  const checks = { Tests: { status: 'completed', conclusion: 'skipped' } };
  assert.equal(decide(snap({ prs: [pr(1, { checks, behindBy: 0 })] }))[0].type, 'merge');
});

test('fork PRs are refused, because queue CI could read repo secrets', () => {
  const a = decide(snap({ prs: [pr(1, { fromFork: true }), pr(2)] }));
  assert.deepEqual(types(a), ['dequeue', 'build']);
  assert.match(a[0].reason, /forks/);
});

test('a PR with failing checks further back in line is left alone', () => {
  const failing = { Tests: { status: 'completed', conclusion: 'failure', url: 'f' } };
  const s = snap({ prs: [pr(1), pr(2, { checks: failing })], tests: { 1: testFor(1, { run: run() }) } });
  assert.deepEqual(types(decide(s)), ['idle']);
});

const done = { status: 'completed', conclusion: 'success' };
test('a green queue run that skipped every required job does not merge', () => {
  const skipped = { Tests: { status: 'completed', conclusion: 'skipped' } };
  const t = testFor(1, { run: run({ status: 'completed', conclusion: 'success' }), checks: skipped });
  const [a] = decide(snap({ prs: [pr(1)], tests: { 1: t } }));
  assert.equal(a.type, 'dequeue');
  assert.match(a.reason, /every required check was skipped/);
});

test('a green queue run missing a named check does not merge', () => {
  const t = testFor(1, { run: run({ status: 'completed', conclusion: 'success' }), checks: {} });
  const [a] = decide(snap({ prs: [pr(1)], tests: { 1: t } }));
  assert.match(a.reason, /"Tests" did not report/);
});

test('queueRunVerdict: skipped is fine as long as something ran', () => {
  const names = ['Build', 'Backend Build'];
  assert.equal(queueRunVerdict({ Build: done, 'Backend Build': { status: 'completed', conclusion: 'skipped' } }, names), null);
  assert.match(queueRunVerdict({ Build: done, 'Backend Build': { status: 'completed', conclusion: 'failure' } }, names), /"Backend Build" did not pass/);
  assert.match(queueRunVerdict({ Build: done }, names), /did not report/);
});

test('queue checks can differ from PR checks', () => {
  const cfg = { ...config, queueChecks: ['Build'] };
  const t = testFor(1, { run: run({ status: 'completed', conclusion: 'success' }), checks: { Build: done } });
  assert.equal(decide(snap({ config: cfg, prs: [pr(1)], tests: { 1: t } }))[0].type, 'merge');
});

test('hotfix waits while the front PR has a finished green test that has not merged yet', () => {
  const t = testFor(1, { run: run({ status: 'completed', conclusion: 'success' }) });
  const [a] = decide(snap({ prs: [pr(1), pr(2, { labels: ['queue:hotfix'] })], tests: { 1: t } }));
  assert.equal(a.type, 'merge');
  assert.equal(a.pr, 1);
});

test('hotfix waits while the front PR is dispatched but CI has not started', () => {
  const [a] = decide(snap({ prs: [pr(1), pr(2, { labels: ['queue:hotfix'] })], tests: { 1: testFor(1) } }));
  assert.deepEqual(a, { type: 'idle', reason: 'waiting for queue CI to start for #1' });
});

test('hotfix waits while the front PR is re-tested after main moved', () => {
  const t = testFor(1, { run: run({ status: 'completed', conclusion: 'success' }) });
  const [a] = decide(snap({ mainSha: 'main2', prs: [pr(1), pr(2, { labels: ['queue:hotfix'] })], tests: { 1: t } }));
  assert.equal(a.type, 'build');
  assert.equal(a.pr, 1);
});

test('after a final failure the in-flight PR is removed and the hotfix goes next', () => {
  const t = testFor(1, { run: run({ status: 'completed', conclusion: 'failure', attempt: 2 }) });
  const a = decide(snap({ prs: [pr(1), pr(2, { labels: ['queue:hotfix'] })], tests: { 1: t } }));
  assert.deepEqual(types(a), ['dequeue']);
});

const prCi = (over = {}) => ({ runId: 5, url: 'r5', base: 'main1', tree: 'ct1', checks: green, ...over });

test('PR behind main whose own CI ran on current main merges without a queue run', () => {
  const [a] = decide(snap({ prs: [pr(1, { prCi: prCi() })] }));
  assert.equal(a.type, 'merge');
  assert.equal(a.expectTree, 'ct1');
  assert.match(a.via, /PR CI/);
});

test('PR CI on an older main is not enough', () => {
  const [a] = decide(snap({ prs: [pr(1, { prCi: prCi({ base: 'main0' }) })] }));
  assert.equal(a.type, 'build');
});

test('PR CI that skipped every queue check is not enough', () => {
  const skipped = { Tests: { status: 'completed', conclusion: 'skipped', url: 'u' } };
  const [a] = decide(snap({ prs: [pr(1, { prCi: prCi({ checks: skipped }) })] }));
  assert.equal(a.type, 'build');
});

test('PR CI missing a queue check is not enough', () => {
  const cfg = { ...config, queueChecks: ['Tests', 'Build'] };
  const [a] = decide(snap({ config: cfg, prs: [pr(1, { prCi: prCi() })] }));
  assert.equal(a.type, 'build');
});

import { classifyAttempt } from '../decide.mjs';
const job = (conclusion, steps) => ({ conclusion, steps });
const step = (name, conclusion) => ({ name, conclusion });

test('classifyAttempt: runner and GitHub failures are infra, test failures are not', () => {
  assert.equal(classifyAttempt('startup_failure', []), 'infra');
  assert.equal(classifyAttempt('cancelled', []), 'infra');
  // Runner lost: the job failed but none of its steps did.
  assert.equal(classifyAttempt('failure', [job('failure', [step('Run tests', 'cancelled')])]), 'infra');
  assert.equal(classifyAttempt('failure', [job('failure', [step('Set up job', 'failure')])]), 'infra');
  assert.equal(classifyAttempt('failure', [job('failure', [step('Run actions/checkout@v7', 'failure')])]), 'infra');
  // A real failure, with the matrix cancelling the other shard.
  assert.equal(classifyAttempt('failure', [job('failure', [step('Run tests', 'failure')]), job('cancelled', [])]), 'fail');
  // A lost shard makes the report job fail too: still infra, so it is retried.
  assert.equal(classifyAttempt('failure', [job('failure', []), job('failure', [step('Check shards', 'failure')])]), 'infra');
});

const red = (history) => testFor(1, { run: run({ status: 'completed', conclusion: 'failure', attempt: history.length, history }) });

test('infra failure: full re-run, without using the flake retry', () => {
  const [a] = decide(snap({ prs: [pr(1)], tests: { 1: red(['infra']) } }));
  assert.equal(a.type, 'rerun');
  assert.equal(a.full, true);
  // A real failure after an infra one still gets its flake retry.
  assert.equal(decide(snap({ prs: [pr(1)], tests: { 1: red(['infra', 'fail']) } }))[0].type, 'rerun');
  assert.equal(decide(snap({ prs: [pr(1)], tests: { 1: red(['infra', 'fail', 'fail']) } }))[0].type, 'dequeue');
});

test('repeated infra failures: the queue pauses after the budget, the PR keeps its place', () => {
  assert.equal(decide(snap({ prs: [pr(1)], tests: { 1: red(['infra', 'infra', 'infra']) } }))[0].type, 'rerun');
  const [a] = decide(snap({ prs: [pr(1)], tests: { 1: red(['infra', 'infra', 'infra', 'infra']) } }));
  assert.equal(a.type, 'pause');
  assert.match(a.reason, /keeps its place/);
});

test('nothing an outage can cause removes a PR', () => {
  const cases = [
    testFor(1, { createdAt: ago(60) }),                                                       // CI never started
    testFor(1, { run: run({ status: 'queued', createdAt: ago(120) }) }),                      // no runner
    testFor(1, { run: run({ startedAt: ago(90) }) }),                                         // hung
    red(['infra', 'infra', 'infra', 'infra', 'infra']),                                       // keeps failing
  ];
  for (const t of cases) {
    assert.ok(!types(decide(snap({ prs: [pr(1)], tests: { 1: t } }))).includes('dequeue'));
  }
});

test('a queued run waits for a runner without a timeout', () => {
  const t = testFor(1, { run: run({ status: 'queued', createdAt: ago(90), startedAt: ago(90) }) });
  const [a] = decide(snap({ prs: [pr(1)], tests: { 1: t } }));
  assert.equal(a.type, 'idle');
  assert.match(a.reason, /waiting for a runner/);
});

const sh = (over = {}) => snap({ config: { ...config, mode: 'shadow' }, ...over });
const fin = (conclusion, over = {}) => run({ status: 'completed', conclusion, ...over });

test('shadow: a PR the real queue would merge straight away still gets a queue test', () => {
  const [a] = decide(sh({ prs: [pr(1, { behindBy: 0 })] }));
  assert.equal(a.type, 'build');
  assert.match(a.reason, /would merge now \(up to date with main\)/);
});

test('shadow: a passed test is recorded as a would-merge and the next PR is tested', () => {
  const a = decide(sh({ prs: [pr(1), pr(2)], tests: { 1: testFor(1, { run: fin('success') }) } }));
  assert.deepEqual(types(a), ['shadow', 'build']);
  assert.equal(a[0].would, 'merge');
  assert.equal(a[1].pr, 2);
});

test('shadow: main moving during a test does not restart it', () => {
  const a = decide(sh({ mainSha: 'main2', prs: [pr(1)], tests: { 1: testFor(1, { run: run() }) } }));
  assert.deepEqual(a, [{ type: 'idle', reason: 'testing #1' }]);
});

test('shadow: a finished test stays finished after main moves', () => {
  const a = decide(sh({ mainSha: 'main2', prs: [pr(1)], tests: { 1: testFor(1, { run: fin('success') }) } }));
  assert.deepEqual(types(a), ['shadow', 'idle']);
  assert.equal(a[1].reason, 'every queued PR has a shadow result');
});

test('shadow: red tests are re-run once, then recorded as a would-remove', () => {
  const first = decide(sh({ prs: [pr(1)], tests: { 1: testFor(1, { run: fin('failure', { history: ['fail'] }) }) } }));
  assert.equal(first[0].type, 'rerun');
  const second = decide(sh({ prs: [pr(1)], tests: { 1: testFor(1, { run: fin('failure', { attempt: 2, history: ['fail', 'fail'] }) }) } }));
  assert.equal(second[0].type, 'shadow');
  assert.equal(second[0].would, 'dequeue');
});

test('shadow: running out of infra retries is recorded, not a pause', () => {
  const history = ['infra', 'infra', 'infra', 'infra'];
  const a = decide(sh({ prs: [pr(1)], tests: { 1: testFor(1, { run: fin('failure', { attempt: 4, history }) }) } }));
  assert.equal(a[0].type, 'shadow');
  assert.equal(a[0].would, 'pause');
  assert.ok(!types(a).includes('pause'));
});

test('shadow: conflicting, already-merged and fork PRs are recorded and skipped', () => {
  const a = decide(sh({ prs: [pr(1, { mergeable: false }), pr(2, { aheadBy: 0 }), pr(3, { fromFork: true }), pr(4)] }));
  assert.deepEqual(types(a), ['shadow', 'shadow', 'shadow', 'build']);
  assert.equal(a[3].pr, 4);
});

test('shadow: an author push during a test is recorded, not removed, and not retested', () => {
  const a = decide(sh({ prs: [pr(1, { headSha: 'new' })], tests: { 1: testFor(1, { run: run() }) } }));
  assert.equal(a[0].type, 'shadow');
  assert.ok(!types(a).includes('dequeue') && !types(a).includes('build'));
});

test('shadow: never emits merge, dequeue or pause', () => {
  const cases = [
    sh({ prs: [pr(1, { behindBy: 0 })] }),
    sh({ prs: [pr(1)], tests: { 1: testFor(1, { run: fin('success'), checks: {} }) } }),
    sh({ prs: [pr(1)], tests: { 1: testFor(1, { createdAt: ago(60) }) } }),
    sh({ prs: [pr(1, { prCi: { base: 'main1', tree: 't', checks: green } })] }),
  ];
  for (const s of cases) for (const a of decide(s)) assert.ok(!['merge', 'dequeue', 'pause'].includes(a.type), JSON.stringify(a));
});
