import { createServer } from 'node:http';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agents, createRun, demoAgent, ollamaAgent, orchestrate, presets, record, terminal } from './workflow.mjs';

const model = process.env.OLLAMA_MODEL?.trim();
const executeLive = model && ollamaAgent(model, process.env.OLLAMA_URL);
const host = '127.0.0.1';
const port = Number(process.env.PORT ?? 4173);
const dataDir = process.env.RELAY_DATA_DIR || fileURLToPath(new URL('./.relay/', import.meta.url));
const runs = new Map();
const controllers = new Map();
const streams = new Map();
const publicFiles = new Map([['/', ['index.html', 'text/html']], ['/styles.css', ['styles.css', 'text/css']], ['/app.js', ['app.js', 'text/javascript']]]);

await mkdir(dataDir, { recursive: true });

async function save(run) {
  const destination = join(dataDir, `${run.id}.json`);
  await writeFile(`${destination}.tmp`, JSON.stringify(run));
  await rename(`${destination}.tmp`, destination);
}

for (const file of await readdir(dataDir)) {
  if (!/^[a-f0-9-]{36}\.json$/.test(file)) continue;
  try {
    const run = JSON.parse(await readFile(join(dataDir, file), 'utf8'));
    if (!terminal.has(run.status)) {
      run.status = 'failed';
      run.endedAt = Date.now();
      for (const node of Object.values(run.nodes)) {
        if (['pending', 'running', 'retrying'].includes(node.status)) node.status = 'skipped';
      }
      record(run, 'run.failed', 'Workflow interrupted by a server restart', { level: 'error' });
      await save(run);
    }
    runs.set(run.id, run);
  } catch (error) {
    console.warn(`Could not restore ${file}: ${error.message}`);
  }
}

const preset = presets[0];
const sample = createRun({ id: 'example', prompt: preset.brief, provider: 'demo', preset: preset.id });
sample.startedAt -= 8_000;
let sampleTime = sample.startedAt;
await orchestrate(sample, { execute: (context) => demoAgent(context, { instant: true }), now: () => (sampleTime += 420) });
runs.set(sample.id, sample);

const json = (res, status, body) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
const summary = ({ id, prompt, provider, preset, status, startedAt, endedAt }) => ({ id, prompt, provider, preset, status, startedAt, endedAt });
const snapshot = (run) => `event: snapshot\ndata: ${JSON.stringify(run)}\n\n`;

async function readBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 20_000) return null;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
}

async function route(req, res) {
  const { pathname } = new URL(req.url, 'http://localhost');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method === 'GET' && publicFiles.has(pathname)) {
    const [file, type] = publicFiles.get(pathname);
    const body = await readFile(new URL(`./public/${file}`, import.meta.url));
    return res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-cache' }).end(body);
  }
  if (req.method === 'GET' && pathname === '/api/config') {
    return json(res, 200, { model: model || null, presets: presets.map(({ id, name, brief }) => ({ id, name, brief })), agents: agents.map(({ id, name, role, needs }) => ({ id, name, role, needs })) });
  }
  if (req.method === 'GET' && pathname === '/api/runs') {
    return json(res, 200, [...runs.values()].sort((a, b) => b.startedAt - a.startedAt).map(summary));
  }
  if (req.method === 'POST' && pathname === '/api/runs') {
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return json(res, 403, { error: 'Origin rejected.' });
    if (!req.headers['content-type']?.startsWith('application/json')) return json(res, 415, { error: 'Expected application/json.' });
    const body = await readBody(req);
    const selected = presets.find(({ id }) => id === body?.preset);
    const provider = body?.provider;
    const prompt = provider === 'demo' ? selected?.brief : typeof body?.prompt === 'string' ? body.prompt.trim() : '';
    if (!['demo', 'ollama'].includes(provider) || !prompt || prompt.length > 4000) return json(res, 400, { error: 'Choose a demo brief or enter a brief of up to 4,000 characters.' });
    if (provider === 'ollama' && !executeLive) return json(res, 409, { error: 'Ollama is not configured on this server.' });
    if (controllers.size >= 4) return json(res, 429, { error: 'Four workflows are already active.' });
    const run = createRun({ prompt, provider, preset: provider === 'demo' ? selected.id : null });
    const controller = new AbortController();
    controllers.set(run.id, controller);
    try { await save(run); } catch (error) { controllers.delete(run.id); throw error; }
    runs.set(run.id, run);
    json(res, 201, run);
    let checkpoint = Promise.resolve();
    void orchestrate(run, {
      signal: controller.signal,
      execute: provider === 'demo' ? demoAgent : executeLive,
      onUpdate: (updated) => {
        const persisted = structuredClone(updated);
        checkpoint = checkpoint.then(() => save(persisted)).catch((error) => console.error(`Could not save ${persisted.id}: ${error.message}`));
        if (terminal.has(updated.status)) return;
        for (const client of streams.get(updated.id) ?? []) client.write(snapshot(updated));
      },
    }).then(async () => {
      await checkpoint;
      for (const client of streams.get(run.id) ?? []) client.end(snapshot(run));
    }).finally(() => controllers.delete(run.id));
    return;
  }
  const match = pathname.match(/^\/api\/runs\/([\w-]+)(?:\/(events|cancel))?$/);
  if (!match || !runs.has(match[1])) return json(res, 404, { error: 'Resource not found.' });
  const [, id, action] = match;
  const run = runs.get(id);
  if (req.method === 'GET' && !action) return json(res, 200, run);
  if (req.method === 'POST' && action === 'cancel') {
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return json(res, 403, { error: 'Origin rejected.' });
    if (terminal.has(run.status) || !controllers.has(id)) return json(res, 409, { error: 'This run has already ended.' });
    controllers.get(id).abort();
    return json(res, 202, { status: 'cancelling' });
  }
  if (req.method === 'GET' && action === 'events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
    if (terminal.has(run.status)) return res.end(snapshot(run));
    if (!streams.has(id)) streams.set(id, new Set());
    const clients = streams.get(id);
    clients.add(res);
    res.write(snapshot(run));
    const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15_000);
    res.on('close', () => {
      clearInterval(heartbeat);
      clients.delete(res);
      if (clients.size === 0) streams.delete(id);
    });
    return;
  }
  return json(res, 405, { error: 'Method not allowed.' });
}

createServer((req, res) => {
  route(req, res).catch((error) => {
    console.error(error);
    if (!res.headersSent) json(res, 500, { error: 'The server could not complete the request.' });
    else res.end();
  });
}).listen(port, host, function () {
  console.log(`Relay is running at http://${host}:${this.address().port}`);
});
