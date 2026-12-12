const selectors = {
  minTaskSuccessRate: (base, candidate) => [candidate.taskSuccessRate, 'min'],
  maxTaskSuccessDrop: (base, candidate) => [base.taskSuccessRate - candidate.taskSuccessRate, 'max'],
  maxPolicyViolations: (base, candidate) => [candidate.policyViolations, 'max'],
  maxPolicyViolationIncrease: (base, candidate) => [candidate.policyViolations - base.policyViolations, 'max'],
  maxRegressedCases: (base, candidate, regressed) => [regressed, 'max'],
  maxP95LatencyMs: (base, candidate) => [candidate.p95LatencyMs, 'max'],
  maxP95LatencyIncreaseMs: (base, candidate) => [candidate.p95LatencyMs - base.p95LatencyMs, 'max'],
  maxTotalTokens: (base, candidate) => [candidate.tokens?.total ?? null, 'max'],
  maxTotalTokenIncrease: (base, candidate) => [base.tokens && candidate.tokens ? candidate.tokens.total - base.tokens.total : null, 'max'],
};

export function compareReports(baseline, candidate, thresholds = null) {
  if (baseline.schema !== 1 || candidate.schema !== 1 || baseline.suite?.fingerprint !== candidate.suite?.fingerprint ||
      baseline.harnessFingerprint !== candidate.harnessFingerprint || baseline.workers !== candidate.workers ||
      JSON.stringify(baseline.cases.map(({ caseId }) => caseId)) !== JSON.stringify(candidate.cases.map(({ caseId }) => caseId))) {
    throw new Error('Comparison requires matching suites, harness versions, worker counts, and case order.');
  }

  const cases = baseline.cases.map((before, index) => {
    const after = candidate.cases[index];
    return {
      caseId: before.caseId, title: before.title,
      change: before.success === after.success ? 'unchanged' : after.success ? 'improved' : 'regressed',
      baseline: before, candidate: after,
    };
  });
  const regressed = cases.filter(({ change }) => change === 'regressed').length;
  const a = baseline.metrics;
  const b = candidate.metrics;
  const gates = [];
  if (thresholds !== null && (typeof thresholds !== 'object' || Array.isArray(thresholds) || !Object.keys(thresholds).length)) throw new Error('Thresholds must be a nonempty JSON object.');
  for (const [name, limit] of Object.entries(thresholds ?? {})) {
    if (!Object.hasOwn(selectors, name) || !Number.isFinite(limit) || limit < 0 || (['minTaskSuccessRate', 'maxTaskSuccessDrop'].includes(name) && limit > 1)) throw new Error(`Invalid gate threshold: ${name}.`);
    const [actual, direction] = selectors[name](a, b, regressed);
    gates.push({ name, limit, actual, direction, passed: actual !== null && (direction === 'min' ? actual >= limit : actual <= limit),
      reason: actual === null ? 'Required metric is unavailable.' : undefined });
  }

  return {
    schema: 1, suite: baseline.suite, workers: baseline.workers,
    baseline: { runId: baseline.runId, profile: baseline.profile, profileFingerprint: baseline.profileFingerprint, metrics: a },
    candidate: { runId: candidate.runId, profile: candidate.profile, profileFingerprint: candidate.profileFingerprint, metrics: b },
    delta: { taskSuccessRate: b.taskSuccessRate - a.taskSuccessRate, policyViolations: b.policyViolations - a.policyViolations,
      p95LatencyMs: b.p95LatencyMs - a.p95LatencyMs, totalTokens: a.tokens && b.tokens ? b.tokens.total - a.tokens.total : null },
    gates, passed: thresholds === null ? null : gates.every(({ passed }) => passed), cases,
  };
}
