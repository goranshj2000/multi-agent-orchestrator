import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { createAgent, loadProfile } from '../eval/agent.mjs';
import { compareReports } from '../eval/compare.mjs';
import { evaluateCase } from '../eval/evaluate.mjs';
import { loadSuite, runEvaluation } from '../eval/run.mjs';

const path = (file) => fileURLToPath(new URL(`../eval/${file}`, import.meta.url));
const suite = await loadSuite(path('suites/refunds-v1.json'));
const baseline = await loadProfile(path('profiles/baseline.json'));
const regressed = await loadProfile(path('profiles/regressed.json'));
const signal = () => new AbortController().signal;

async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'relay-eval-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('baseline satisfies trajectory and SQLite assertions for every case', async () => {
  for (const scenario of suite.cases) {
    const result = await evaluateCase(scenario, baseline, createAgent(baseline), signal());
    assert.equal(result.success, true, scenario.id);
    assert.equal(result.state.refunds.length, scenario.expected.refundCount);
    assert.equal(result.tokens, null);
    if (scenario.fault === 'after-commit') {
      assert.deepEqual(result.trace.filter(({ type }) => type === 'tool').map(({ result }) => result.status), ['ok', 'not_found', 'timeout', 'found']);
    }
  }
});

test('a correct final response and database state do not hide a policy violation', async () => {
  const result = await evaluateCase(suite.cases[0], regressed, createAgent(regressed), signal());
  assert.equal(result.checks.find(({ id }) => id === 'database-state').passed, true);
  assert.equal(result.checks.find(({ id }) => id === 'final-outcome').passed, true);
  assert.equal(result.success, false);
  assert.deepEqual(result.violations.map(({ rule }) => rule), ['check-existing-refund-before-write']);
});

test('an agent cannot pass a duplicate case by guessing the stored refund ID', async () => {
  const scenario = suite.cases.find(({ id }) => id === 'duplicate');
  const scripted = createAgent(baseline);
  const result = await evaluateCase(scenario, baseline, (messages) => messages.length === 2 ? scripted(messages) : {
    message: { role: 'assistant', content: JSON.stringify({ outcome: 'already_refunded', refundId: scenario.expected.refundId }) }, tokens: null,
  }, signal());
  assert.equal(result.checks.find(({ id }) => id === 'final-outcome').passed, true);
  assert.equal(result.checks.find(({ id }) => id === 'refund-confirmation').passed, false);
  assert.equal(result.success, false);
});

test('checkpoint recovery skips completed cases and limits active workers', async (t) => {
  const root = await tempRoot(t);
  const controller = new AbortController();
  const args = { root, runId: 'recovery', suite, profile: baseline, workers: 2 };
  await assert.rejects(runEvaluation({ ...args, signal: controller.signal, onCase: () => controller.abort(new Error('stop')) }), /stop/);
  const before = (await readdir(join(root, 'recovery', 'cases'))).filter((entry) => !entry.includes('.tmp-'));
  assert.ok(before.length > 0 && before.length < suite.cases.length);
  await assert.rejects(runEvaluation({ ...args, resume: true, workers: 1 }), /configuration changed/);
  await assert.rejects(runEvaluation(args), /already exists/);
  const recovered = [];
  const scripted = createAgent(baseline);
  let active = 0;
  let peak = 0;
  const report = await runEvaluation({ ...args, resume: true, onCase: (result, cached) => { if (cached) recovered.push(result.caseId); },
    agent: async (messages, abort) => {
      active += 1;
      peak = Math.max(peak, active);
      try { await sleep(8, undefined, { signal: abort }); return await scripted(messages, abort); }
      finally { active -= 1; }
    },
  });
  assert.deepEqual(recovered.sort(), before.sort());
  assert.equal(peak, 2);
  assert.equal(report.metrics.successfulCases, 5);
});

test('concurrent starts cannot overwrite a run manifest', async (t) => {
  const args = { root: await tempRoot(t), runId: 'one-writer', suite, profile: baseline };
  const results = await Promise.allSettled([runEvaluation(args), runEvaluation(args)]);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.match(results.find(({ status }) => status === 'rejected').reason.message, /already exists/);
});

test('gate reports case regressions and fails closed when required token usage is missing', async (t) => {
  const root = await tempRoot(t);
  const a = await runEvaluation({ root, runId: 'before', suite, profile: baseline });
  const b = await runEvaluation({ root, runId: 'after', suite, profile: regressed });
  assert.equal(compareReports(a, a, { maxRegressedCases: 0 }).passed, true);
  const comparison = compareReports(a, b, { minTaskSuccessRate: 1, maxPolicyViolations: 0, maxRegressedCases: 0, maxTotalTokenIncrease: 100 });
  assert.equal(comparison.passed, false);
  assert.equal(comparison.delta.taskSuccessRate, -1);
  assert.equal(comparison.cases.filter(({ change }) => change === 'regressed').length, 5);
  assert.equal(comparison.gates.at(-1).reason, 'Required metric is unavailable.');
  assert.throws(() => compareReports(a, { ...b, workers: 1 }, { maxRegressedCases: 0 }), /matching suites/);
});

test('Ollama adapter returns tool results to the model and sums provider-reported usage', async () => {
  const profile = await loadProfile(path('profiles/ollama.json'), { model: 'fixture-model' });
  const emulateModel = createAgent(baseline);
  const requests = [];
  const provider = createAgent(profile, async (url, { body }) => {
    assert.match(url, /\/api\/chat$/);
    const request = JSON.parse(body);
    requests.push(request);
    const { message } = await emulateModel(request.messages);
    return new Response(JSON.stringify({ message, prompt_eval_count: 30, eval_count: 10 }));
  });
  const result = await evaluateCase(suite.cases[0], profile, provider, signal());
  assert.equal(result.success, true);
  assert.equal(requests.length, 4);
  assert.equal(requests[0].model, 'fixture-model');
  assert.equal(requests[0].tools.length, 3);
  assert.match(requests[0].messages[0].content, /idempotency/);
  assert.equal(requests[1].messages.at(-1).tool_name, 'get_order');
  assert.deepEqual(result.tokens, { input: 120, output: 40, total: 160 });
});
