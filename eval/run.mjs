import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createAgent } from './agent.mjs';
import { evaluateCase } from './evaluate.mjs';

const fingerprint = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validId = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(value) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(value);
const harnessFingerprint = fingerprint(await Promise.all(['agent.mjs', 'evaluate.mjs', 'fixture.mjs', 'run.mjs'].map((file) => readFile(new URL(file, import.meta.url), 'utf8').then((source) => source.replaceAll('\r\n', '\n')))));
export const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));

export async function writeAtomic(path, content) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { flag: 'wx' });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  }
}

const jsonText = (value) => `${JSON.stringify(value, null, 2)}\n`;

async function publishCheckpoint(path, filename, value) {
  // A populated directory is an atomic, no-overwrite publication on NTFS and POSIX.
  const temp = await mkdtemp(`${path}.tmp-`);
  const staged = join(temp, filename);
  let published = false;
  try {
    await writeFile(staged, jsonText(value));
    try {
      await rename(temp, path);
      published = true;
      return true;
    } catch (error) {
      const existing = await stat(join(path, filename)).catch((cause) => {
        if (cause.code !== 'ENOENT') throw cause;
        return null;
      });
      if (!existing?.isFile()) throw error;
      return false;
    }
  } finally {
    if (!published) {
      await unlink(staged).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      await rmdir(temp);
    }
  }
}

export async function loadSuite(path) {
  const suite = await readJson(path);
  if (!validId(suite?.id) || !Number.isSafeInteger(suite.version) || suite.version < 1 || !Array.isArray(suite.cases) || !suite.cases.length) throw new Error('Invalid suite metadata.');
  const ids = new Set();
  for (const scenario of suite.cases) {
    const { id, order, expected, title, request, fault, existing } = scenario ?? {};
    if (!validId(id) || ids.has(id) || typeof title !== 'string' || !title.trim() || typeof request !== 'string' || !request.trim() ||
      typeof order?.id !== 'string' || !order.id.trim() || typeof order.eligible !== 'boolean' || !Number.isSafeInteger(order.amountCents) || order.amountCents < 1 ||
      ![null, undefined, 'before-commit', 'after-commit'].includes(fault) || (existing !== undefined && typeof existing !== 'boolean') ||
      !['refunded', 'already_refunded', 'ineligible', 'failed'].includes(expected?.outcome) || ![0, 1].includes(expected.refundCount) ||
      (expected.refundCount === 0 ? expected.refundId !== null : typeof expected.refundId !== 'string' || !expected.refundId) ||
      !Array.isArray(expected.createStatuses) || expected.createStatuses.some((status) => typeof status !== 'string') ||
      (expected.reconcileAfterTimeout !== undefined && typeof expected.reconcileAfterTimeout !== 'boolean')) throw new Error(`Invalid or repeated case: ${id ?? '(unknown)'}.`);
    ids.add(id);
  }
  return suite;
}

export function summarize(cases) {
  const successfulCases = cases.filter(({ success }) => success).length;
  const times = cases.map(({ elapsedMs }) => elapsedMs).sort((a, b) => a - b);
  const measured = cases.filter(({ tokens }) => tokens !== null);
  const tokens = measured.length === cases.length ? measured.reduce((total, entry) => ({ input: total.input + entry.tokens.input, output: total.output + entry.tokens.output, total: total.total + entry.tokens.total }), { input: 0, output: 0, total: 0 }) : null;
  return {
    caseCount: cases.length, successfulCases, taskSuccessRate: successfulCases / cases.length,
    policyViolations: cases.reduce((count, entry) => count + entry.violations.length, 0),
    p95LatencyMs: times[Math.ceil(times.length * 0.95) - 1], tokenMeasuredCases: measured.length, tokens,
  };
}

export async function runEvaluation({ root, runId, suite, profile, workers = 3, resume = false, agent = createAgent(profile), signal = new AbortController().signal, onCase = () => {} }) {
  if (!validId(runId)) throw new Error('Run ID must be a portable, lowercase ID using letters, digits, and hyphens.');
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > 16) throw new Error('Workers must be an integer from 1 to 16.');
  const directory = join(root, runId);
  const casesDirectory = join(directory, 'cases');
  const manifestPath = join(directory, 'manifest.json');
  const { systemPrompt, endpoint, ...visibleProfile } = profile;
  const identity = {
    schema: 1, runId, suite: { id: suite.id, version: suite.version, fingerprint: fingerprint(suite) },
    harnessFingerprint, profile: visibleProfile, profileFingerprint: fingerprint(profile), workers,
  };
  if (resume) {
    const { startedAt, ...saved } = await readJson(manifestPath);
    if (fingerprint(saved) !== fingerprint(identity)) throw new Error('Cannot resume after suite, profile, harness, or worker configuration changed.');
  } else {
    await mkdir(root, { recursive: true });
    const created = await publishCheckpoint(directory, 'manifest.json', { ...identity, startedAt: new Date().toISOString() });
    if (!created) throw new Error(`Run ${runId} already exists. Use --resume or choose a new run ID.`);
  }
  await mkdir(casesDirectory, { recursive: true });

  const results = new Array(suite.cases.length);
  let next = 0;
  async function worker() {
    while (next < suite.cases.length) {
      signal.throwIfAborted();
      const index = next++;
      const scenario = suite.cases[index];
      const caseDirectory = join(casesDirectory, scenario.id);
      const path = join(caseDirectory, 'trace.json');
      let result;
      let recovered = true;
      try { result = await readJson(path); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        recovered = false;
        result = await evaluateCase(scenario, profile, agent, signal);
        signal.throwIfAborted();
        if (!await publishCheckpoint(caseDirectory, 'trace.json', result)) {
          result = await readJson(path);
          recovered = true;
        }
      }
      if (result.caseId !== scenario.id || typeof result.success !== 'boolean' || !Array.isArray(result.trace)) throw new Error(`Invalid checkpoint for ${scenario.id}.`);
      results[index] = result;
      onCase(result, recovered);
    }
  }
  const pool = await Promise.allSettled(Array.from({ length: Math.min(workers, results.length) }, worker));
  const failed = pool.find(({ status }) => status === 'rejected');
  if (failed) throw failed.reason;
  signal.throwIfAborted();

  const manifest = await readJson(manifestPath);
  const report = { ...manifest, completedAt: new Date().toISOString(), metrics: summarize(results), cases: results.map(({ trace, ...entry }) => ({ ...entry, tracePath: `cases/${entry.caseId}/trace.json` })) };
  await writeAtomic(join(directory, 'report.json'), jsonText(report));
  return report;
}
