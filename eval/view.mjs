const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const percent = (value) => `${(value * 100).toFixed(0)}%`;
const signed = (value) => `${value > 0 ? '+' : ''}${value}`;
const labels = {
  minTaskSuccessRate: 'Minimum task success', maxTaskSuccessDrop: 'Maximum success drop', maxPolicyViolations: 'Maximum policy violations',
  maxPolicyViolationIncrease: 'Maximum violation increase', maxRegressedCases: 'Maximum regressed cases', maxP95LatencyMs: 'Maximum p95 latency',
  maxP95LatencyIncreaseMs: 'Maximum p95 increase', maxTotalTokens: 'Maximum total tokens', maxTotalTokenIncrease: 'Maximum token increase',
};
const status = (passed) => `<span class="badge ${passed ? 'good' : 'bad'}">${passed ? 'Pass' : 'Fail'}</span>`;
const pretty = (value) => escape(JSON.stringify(value, null, 2));

function tracePane(result, trace, side) {
  return `<section class="trace-pane"><h3>${side} ${status(result.success)}</h3><p>${result.elapsedMs} ms · ${result.tokens?.total ?? 'Unmeasured'} tokens</p>
    <ul class="checks">${result.checks.map((check) => `<li>${status(check.passed)} ${escape(check.id.replaceAll('-', ' '))}${check.passed ? '' : `<pre>${typeof check.detail === 'string' ? escape(check.detail) : pretty(check.detail)}</pre>`}</li>`).join('')}</ul>
    ${result.violations.length ? `<h4>Policy violations</h4><ul>${result.violations.map(({ rule, seq }) => `<li>${escape(rule)} <small>at event ${seq}</small></li>`).join('')}</ul>` : ''}
    <details class="raw"><summary>Tool trajectory</summary><ol>${trace.filter(({ type }) => type === 'tool').map(({ seq, name, args, result: response }) => `<li><strong>${escape(name || 'Unknown tool')}</strong> <small>#${seq} · ${escape(response.status)}</small><pre>${pretty({ arguments: args, result: response })}</pre></li>`).join('') || '<li>No tool calls executed.</li>'}</ol></details>
    <details class="raw"><summary>Final response and database rows</summary><pre>${pretty({ response: result.final, state: result.state, error: result.error })}</pre></details>
    <details class="raw"><summary>Full event trace</summary><pre>${pretty(trace)}</pre></details>
  </section>`;
}

export function comparisonHtml(comparison, traces) {
  const { baseline, candidate, delta, gates, passed, cases, suite, workers } = comparison;
  const a = baseline.metrics;
  const b = candidate.metrics;
  const metric = (name, before, after, change) => `<article class="metric"><span>${name}</span><strong>${after}</strong><small>Baseline ${before} <b>${change}</b></small></article>`;
  const gateValue = ({ name }, value) => value === null ? 'Unavailable' : /TaskSuccess/.test(name) ? percent(value) : `${value}${name.includes('Latency') ? ' ms' : ''}`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Relay · Regression report</title>
  <style>
    :root{color-scheme:dark;font:15px/1.55 system-ui,sans-serif;color:#f4efff;background:#111017;--muted:#b8b2c8;--line:#343044;--panel:#191822;--violet:#c8afff;--mint:#8be6c6;--red:#ff9aaa}*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at top left,#271c3a,transparent 52vh)}main{max-width:1160px;margin:auto;padding:0 28px 46px}header{border-bottom:1px solid var(--line);padding:14px 0;font-weight:720;display:flex;align-items:center;justify-content:space-between;gap:10px}.brand{display:flex;align-items:center;gap:8px}.mark{background:#b496ff;color:#21123d;width:29px;height:29px;border-radius:8px;text-align:center;line-height:29px}.intro{padding:38px 0 23px}.kicker{font:12px ui-monospace,monospace;letter-spacing:.13em;color:var(--violet);text-transform:uppercase}.intro h1{font-size:clamp(32px,7vw,59px);line-height:1.04;letter-spacing:-.06em;margin:9px 0}.intro p,p{margin:4px 0;color:var(--muted)}.badge{display:inline-flex;align-items:center;border:1px solid var(--line);border-radius:20px;padding:3px 9px;font:12px ui-monospace,monospace;white-space:nowrap}.good{color:var(--mint);background:#1b3029;border-color:#36574a}.bad{color:var(--red);background:#38202a;border-color:#653743}.metrics{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}.metric,.panel,.case{background:var(--panel);border:1px solid var(--line);border-radius:12px}.metric{min-width:0;padding:13px 14px;display:grid;gap:4px}.metric span,small{color:var(--muted)}.metric strong{line-height:1.15;font:650 clamp(19px,3vw,31px) ui-monospace,monospace}.metric b{margin-left:6px;color:var(--violet)}h2{font-size:19px;margin:24px 0 8px}.panel{overflow:auto}table{border-collapse:collapse;width:100%;min-width:420px;text-align:left}th,td{padding:9px 13px;border-bottom:1px solid var(--line)}th{color:var(--muted);font-size:13px}tr:last-child td{border:0}.case{margin-bottom:8px}.case summary{cursor:pointer;padding:11px 13px}.case summary:focus-visible{outline:2px solid var(--violet);outline-offset:1px}.case summary>span:first-of-type{margin-left:6px;font-weight:630}.case summary .badge{margin-left:9px}.trace-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;padding:0 12px 12px}.trace-pane{min-width:0;border:1px solid var(--line);border-radius:8px;background:#14131d;padding:10px}.trace-pane h3,.trace-pane h4{margin:3px 0}.trace-pane h3 .badge{margin-left:7px}.checks{padding:0;list-style:none}.checks li{margin:4px 0}.raw{border-top:1px solid var(--line)}.raw summary{padding:8px 0}.raw ol{padding-left:22px}.request{margin:0 13px 10px}.raw pre,.checks pre{font:12px/1.5 ui-monospace,monospace;background:#201c2a;color:#e2d9ef;padding:8px;border-radius:5px;max-height:350px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere} @media(max-width:680px){main{padding-inline:13px}.metrics{grid-template-columns:repeat(2,1fr)}.trace-grid{grid-template-columns:1fr}.intro{padding-top:25px}}
  </style></head><body><main>
  <header><span class="brand"><span class="mark" aria-hidden="true">↯</span> Relay</span>${passed === null ? '<span class="badge">Gate disabled</span>' : `<span class="badge ${passed ? 'good' : 'bad'}">Release gate ${passed ? 'passed' : 'failed'}</span>`}</header>
  <div class="intro"><div class="kicker">${escape(suite.id)} v${suite.version} · ${workers} workers</div><h1>Regression report</h1><p>${escape(baseline.runId)} → ${escape(candidate.runId)} · ${cases.length} cases</p><p>${escape(baseline.profile.model ?? baseline.profile.id)} → ${escape(candidate.profile.model ?? candidate.profile.id)}</p></div>
  <section class="metrics" aria-label="Comparison metrics">${metric('Task success', percent(a.taskSuccessRate), percent(b.taskSuccessRate), `${signed(Math.round(delta.taskSuccessRate * 100))} pp`)}
  ${metric('Policy violations', a.policyViolations, b.policyViolations, signed(delta.policyViolations))}${metric('Total tokens', a.tokens?.total ?? 'Unmeasured', b.tokens?.total ?? 'Unmeasured', delta.totalTokens === null ? '' : signed(delta.totalTokens))}
  ${metric('p95 latency', `${a.p95LatencyMs} ms`, `${b.p95LatencyMs} ms`, `${signed(delta.p95LatencyMs)} ms`)}</section>
  ${gates.length ? `<h2>Release checks</h2><div class="panel"><table><thead><tr><th>Threshold</th><th>Limit</th><th>Actual</th><th>Result</th></tr></thead><tbody>${gates.map((gate) => `<tr><td>${escape(labels[gate.name])}</td><td>${gate.direction === 'min' ? '≥' : '≤'} ${gateValue(gate, gate.limit)}</td><td>${gateValue(gate, gate.actual)}</td><td>${status(gate.passed)}</td></tr>`).join('')}</tbody></table></div>` : ''}
  <h2>Case results</h2>${cases.map(({ title, change, baseline: before, candidate: after }, index) => `<details class="case"><summary><span>${escape(title)}</span><span class="badge ${change === 'regressed' ? 'bad' : change === 'improved' ? 'good' : ''}">${escape(change === 'unchanged' ? before.success ? 'Both passed' : 'Both failed' : change)}</span></summary>
    <p class="request">${escape(after.request)}</p><div class="trace-grid">${tracePane(before, traces[index].baseline, 'Baseline')}${tracePane(after, traces[index].candidate, 'Candidate')}</div></details>`).join('')}
  </main></body></html>\n`;
}
