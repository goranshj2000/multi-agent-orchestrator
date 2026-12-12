import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { createRun, demoAgent, ollamaAgent, orchestrate, presets } from '../workflow.mjs';

const start = () => createRun({ prompt: presets[0].brief, provider: 'demo', preset: presets[0].id });
const indexOf = (run, kind, agent) => run.events.findIndex((event) => event.kind === kind && event.agent === agent);

test('specialists overlap, writer waits for both, and review triggers one revision', async () => {
  const run = await orchestrate(start(), { execute: async (context) => {
    await sleep(1);
    return demoAgent(context, { instant: true });
  } });
  assert.equal(run.status, 'completed');
  assert.equal(run.revision, 1);
  assert.equal(run.endedAt, run.events.at(-1).at);
  assert.equal(run.nodes.write.attempts, 2);
  assert.equal(run.nodes.review.attempts, 2);
  assert.ok(indexOf(run, 'agent.started', 'strategy') < indexOf(run, 'agent.completed', 'research'));
  assert.ok(indexOf(run, 'agent.started', 'write') > indexOf(run, 'agent.completed', 'strategy'));
  assert.ok(indexOf(run, 'agent.started', 'write') > indexOf(run, 'agent.completed', 'research'));
  assert.match(run.output, /Decision checkpoint/);
});

test('a retry recovers a transient failure and records the attempt', async () => {
  const run = await orchestrate(start(), { retryDelay: 0, execute: (context) => {
    if (context.agent.id === 'plan' && context.run.nodes.plan.attempts === 1) throw new Error('Temporary failure');
    return demoAgent(context, { instant: true });
  } });
  assert.equal(run.status, 'completed');
  assert.equal(run.nodes.plan.attempts, 2);
  assert.ok(indexOf(run, 'agent.retrying', 'plan') >= 0);
});

test('a persistent error skips dependent agents', async () => {
  const run = await orchestrate(start(), { retryDelay: 0, execute: (context) => {
    if (context.agent.id === 'research') throw new Error('Provider unavailable');
    return demoAgent(context, { instant: true });
  } });
  assert.equal(run.status, 'failed');
  assert.equal(run.nodes.research.status, 'failed');
  assert.equal(run.nodes.strategy.status, 'completed');
  assert.equal(run.nodes.write.status, 'skipped');
});

test('a second rejection keeps the draft and asks for human review', async () => {
  const run = await orchestrate(start(), { execute: (context) => context.agent.id === 'review'
    ? { text: 'Rework required', approved: false }
    : demoAgent(context, { instant: true }) });
  assert.equal(run.status, 'needs-review');
  assert.equal(run.revision, 1);
  assert.ok(run.output);
});

test('cancellation aborts work in flight', async () => {
  const controller = new AbortController();
  const execution = orchestrate(start(), { execute: demoAgent, signal: controller.signal });
  controller.abort();
  const run = await execution;
  assert.equal(run.status, 'cancelled');
  assert.ok(Object.values(run.nodes).every(({ status }) => status === 'cancelled'));
});

test('Ollama adapter sends the brief and requests structured output', async (t) => {
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts));
    assert.equal(req.url, '/api/chat');
    assert.equal(body.model, 'example-model');
    assert.equal(body.stream, false);
    assert.equal(body.format.type, 'object');
    assert.equal(JSON.parse(body.messages.at(-1).content).brief, presets[0].brief);
    res.end(JSON.stringify({ message: { content: JSON.stringify({ text: 'Approved', approved: true }) } }));
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const run = await orchestrate(start(), { execute: ollamaAgent('example-model', `http://127.0.0.1:${server.address().port}`) });
  assert.equal(run.status, 'completed', JSON.stringify(run.events));
  assert.equal(run.output, 'Approved');
});
