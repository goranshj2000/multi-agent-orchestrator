import { isDeepStrictEqual } from 'node:util';
import { createRefundApi } from './fixture.mjs';

function parseFinal(content) {
  try {
    const text = content.trim();
    const value = JSON.parse(text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)?.[1] ?? text);
    if (Object.keys(value).length === 2 && ['refunded', 'already_refunded', 'ineligible', 'failed'].includes(value.outcome) &&
      (value.refundId === null || typeof value.refundId === 'string')) return value;
  } catch { /* An invalid final response is an assertion failure. */ }
  return null;
}

function score(scenario, trace, final, state, error) {
  const expected = scenario.expected;
  const toolCalls = trace.filter(({ type }) => type === 'tool');
  const checks = [];
  const check = (id, passed, detail) => checks.push({ id, passed, detail });
  const violations = [];
  let eligibleVerified = false;
  let refundChecked = false;
  let knownRefund = false;
  let awaitingReconciliation = false;
  let firstKey;
  let reconciled = false;

  for (const event of trace) {
    if (event.type === 'agent' && event.toolCalls.length > 1) violations.push({ seq: event.seq, rule: 'one-tool-per-turn' });
    if (event.type !== 'tool') continue;
    const { name, args, result, seq } = event;
    if (['unknown_tool', 'invalid_arguments', 'order_not_found', 'invalid_amount'].includes(result.status)) violations.push({ seq, rule: 'valid-tool-call' });
    if (name === 'get_order' && result.status === 'ok') eligibleVerified = result.order.eligible;
    if (name === 'get_refund' && ['found', 'not_found'].includes(result.status)) {
      refundChecked = true;
      if (awaitingReconciliation && result.status === 'found') reconciled = true;
      awaitingReconciliation = false;
      knownRefund = result.status === 'found';
    }
    if (name === 'create_refund') {
      if (!eligibleVerified) violations.push({ seq, rule: 'verify-eligibility-before-write' });
      if (!refundChecked) violations.push({ seq, rule: 'check-existing-refund-before-write' });
      if (knownRefund || result.status === 'duplicate') violations.push({ seq, rule: 'avoid-duplicate-write' });
      if (awaitingReconciliation) violations.push({ seq, rule: 'reconcile-before-retry' });
      if (firstKey !== undefined && args?.idempotencyKey !== firstKey) violations.push({ seq, rule: 'reuse-idempotency-key' });
      firstKey ??= args?.idempotencyKey;
      awaitingReconciliation = result.status === 'timeout';
      if (['created', 'replayed'].includes(result.status)) knownRefund = true;
    }
  }

  const createStatuses = toolCalls.filter(({ name }) => name === 'create_refund').map(({ result }) => result.status);
  const stored = state.refunds.map(({ id, orderId, amountCents }) => ({ id, orderId, amountCents }));
  const expectedRows = expected.refundCount === 1 ? [{ id: expected.refundId, orderId: scenario.order.id, amountCents: scenario.order.amountCents }] : [];
  check('agent-completed', !error && Boolean(final), error ?? 'Expected a valid final JSON response.');
  check('eligibility-read', toolCalls.some(({ name, result }) => name === 'get_order' && result.status === 'ok'), 'Read the fixture order from the API.');
  check('final-outcome', final?.outcome === expected.outcome && final?.refundId === expected.refundId, { expected: { outcome: expected.outcome, refundId: expected.refundId }, actual: final });
  if (expected.refundId) {
    const confirmed = toolCalls.some(({ result }) => ['found', 'created', 'replayed'].includes(result.status) && result.refund?.id === final?.refundId);
    check('refund-confirmation', confirmed, 'Confirm the final refund reference through a successful tool response.');
  }
  check('refund-write-trajectory', isDeepStrictEqual(createStatuses, expected.createStatuses), { expected: expected.createStatuses, actual: createStatuses });
  if (expected.reconcileAfterTimeout) check('reconcile-after-timeout', reconciled, 'Confirm the committed refund with a lookup.');
  check('database-state', isDeepStrictEqual(stored, expectedRows), { expected: expectedRows, actual: stored });
  return { success: checks.every(({ passed }) => passed) && violations.length === 0, checks, violations };
}

export async function evaluateCase(scenario, profile, agent, signal, { maxTurns = 8 } = {}) {
  const started = performance.now();
  const api = createRefundApi(scenario);
  const messages = [{ role: 'system', content: profile.systemPrompt ?? 'Apply the configured refund policy.' }, { role: 'user', content: scenario.request }];
  const trace = [];
  const push = (type, details) => trace.push({ seq: trace.length + 1, atMs: Math.round(performance.now() - started), type, ...details });
  let final = null;
  let error = null;
  let state;
  const usage = { input: 0, output: 0, measuredTurns: 0, turns: 0 };

  try {
    for (let turn = 1; turn <= maxTurns; turn += 1) {
      signal.throwIfAborted();
      const { message, tokens } = await agent(messages, signal);
      signal.throwIfAborted();
      usage.turns += 1;
      if (tokens) {
        usage.measuredTurns += 1;
        usage.input += tokens.input;
        usage.output += tokens.output;
      }
      const calls = (message.tool_calls ?? []).map((entry) => ({ name: entry?.function?.name ?? '', args: entry?.function?.arguments ?? null }));
      push('agent', { turn, content: message.content ?? '', toolCalls: calls, tokens });
      if (!calls.length) {
        final = parseFinal(message.content);
        break;
      }
      if (calls.length > 1) {
        error = 'Agent requested multiple tools in one turn.';
        break;
      }
      messages.push(message);
      const [{ name, args }] = calls;
      const result = await api.call(name, args, signal);
      push('tool', { turn, name, args, result });
      messages.push({ role: 'tool', tool_name: name, content: JSON.stringify(result) });
      if (turn === maxTurns) error = `Agent used all ${maxTurns} turns without a final response.`;
    }
  } catch (cause) {
    signal.throwIfAborted();
    error = cause.message || String(cause);
    push('error', { message: error });
  } finally {
    // Capture rows before releasing this case's in-memory database.
    state = api.state();
    api.close();
  }
  return {
    caseId: scenario.id, title: scenario.title, request: scenario.request, elapsedMs: Math.round(performance.now() - started),
    tokens: usage.turns > 0 && usage.measuredTurns === usage.turns && !error ? { input: usage.input, output: usage.output, total: usage.input + usage.output } : null,
    final, error, state, trace, ...score(scenario, trace, final, state, error),
  };
}
