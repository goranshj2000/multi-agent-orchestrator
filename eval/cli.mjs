import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadProfile } from './agent.mjs';
import { compareReports } from './compare.mjs';
import { loadSuite, readJson, runEvaluation, writeAtomic } from './run.mjs';
import { comparisonHtml } from './view.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const help = `Relay · Tool-calling regression evaluator

  node eval/cli.mjs run --id baseline --profile baseline
  node eval/cli.mjs run --id candidate --profile candidate
  node eval/cli.mjs compare baseline candidate --thresholds eval/thresholds.json

Run options: --suite <file> --profile <name|file> --id <id> --workers <1-16>
             --root <directory> --resume --model <name> --prompt <file> --url <url>
Compare options: --root <directory> --thresholds <file> --out <comparison.json>
Exit codes: 0 success, 1 usage or infrastructure error, 2 regression gate failed, 130 interrupted.`;

const string = { type: 'string' };
const controller = new AbortController();
const abort = () => controller.abort(new Error('Evaluation interrupted. Resume with the same options and --resume.'));
process.once('SIGINT', abort);
process.once('SIGTERM', abort);

function profilePath(value) {
  return /^[a-z0-9-]+$/.test(value) ? join(here, 'profiles', `${value}.json`) : resolve(value);
}

async function run(args) {
  const { values } = parseArgs({ args, options: { root: string, id: string, profile: string, suite: string, workers: string, resume: { type: 'boolean' }, model: string, prompt: string, url: string } });
  if (values.resume && !values.id) throw new Error('--resume requires --id.');
  if (values.workers && !/^\d+$/.test(values.workers)) throw new Error('--workers must be an integer.');
  const root = resolve(values.root ?? '.relay-eval');
  const runId = values.id ?? randomUUID();
  const suite = await loadSuite(values.suite ?? join(here, 'suites', 'refunds-v1.json'));
  const profile = await loadProfile(profilePath(values.profile ?? 'baseline'), values);
  const report = await runEvaluation({ root, runId, suite, profile, workers: values.workers === undefined ? 3 : Number(values.workers), resume: values.resume,
    signal: controller.signal, onCase: (result, cached) => console.log(`${cached ? 'REUSED' : result.success ? 'PASS' : 'FAIL'} ${result.caseId} (${result.elapsedMs} ms)`),
  });
  console.log(`${report.metrics.successfulCases}/${report.metrics.caseCount} passed · ${report.metrics.policyViolations} policy violations · p95 ${report.metrics.p95LatencyMs} ms`);
  console.log(join(root, runId, 'report.json'));
}

async function compare(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { root: string, thresholds: string, out: string } });
  if (positionals.length !== 2 || positionals.some((id) => !/^[a-z0-9][a-z0-9-]{0,79}$/.test(id))) throw new Error('Provide baseline and candidate run IDs.');
  const [before, after] = positionals;
  const root = resolve(values.root ?? '.relay-eval');
  const [baseline, candidate] = await Promise.all(positionals.map((id) => readJson(join(root, id, 'report.json'))));
  const thresholds = values.thresholds ? await readJson(resolve(values.thresholds)) : null;
  const comparison = compareReports(baseline, candidate, thresholds);
  const out = resolve(values.out ?? join(root, `compare-${before}-${after}.json`));
  if (!out.endsWith('.json') || positionals.some((id) => out.toLowerCase() === join(root, id, 'report.json').toLowerCase())) throw new Error('Use a separate .json path for --out.');
  const traces = await Promise.all(comparison.cases.map(async ({ caseId }) => {
    if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(caseId)) throw new Error('Invalid case ID in report.');
    const [first, second] = await Promise.all(positionals.map((id) => readJson(join(root, id, 'cases', caseId, 'trace.json'))));
    return { baseline: first.trace, candidate: second.trace };
  }));
  const htmlPath = `${out.slice(0, -5)}.html`;
  await mkdir(dirname(out), { recursive: true });
  await writeAtomic(out, `${JSON.stringify(comparison, null, 2)}\n`);
  await writeAtomic(htmlPath, comparisonHtml(comparison, traces));
  console.log(`${before} → ${after}`);
  for (const [label, field, unit] of [['Task success', 'taskSuccessRate', '%'], ['Policy violations', 'policyViolations', ''], ['p95 latency', 'p95LatencyMs', ' ms'], ['Total tokens', 'tokens', '']]) {
    const display = (metrics) => field === 'tokens' ? metrics.tokens?.total ?? 'unmeasured' : `${unit === '%' ? (metrics[field] * 100).toFixed(1) : metrics[field]}${unit}`;
    console.log(`${label}: ${display(baseline.metrics)} → ${display(candidate.metrics)}`);
  }
  for (const gate of comparison.gates) console.log(`${gate.passed ? 'PASS' : 'FAIL'} ${gate.name}: ${gate.reason ?? `${gate.actual} (limit ${gate.limit})`}`);
  console.log(htmlPath);
  if (comparison.passed === false) process.exitCode = 2;
}

try {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || args.includes('--help')) console.log(help);
  else if (command === 'run') await run(args);
  else if (command === 'compare') await compare(args);
  else throw new Error(`Unknown command: ${command}. See --help.`);
} catch (error) {
  console.error(error.message);
  process.exitCode = controller.signal.aborted ? 130 : 1;
} finally {
  process.removeListener('SIGINT', abort);
  process.removeListener('SIGTERM', abort);
}
