import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { refundTools } from './fixture.mjs';

const toolCall = (name, args) => ({ role: 'assistant', content: '', tool_calls: [{ type: 'function', function: { name, arguments: args } }] });
const finish = (outcome, refundId = null) => ({ role: 'assistant', content: JSON.stringify({ outcome, refundId }) });

function scriptedTurn(messages, policy) {
  const orderId = messages.find(({ role }) => role === 'user').content.match(/\bR-\d+\b/)?.[0];
  const results = messages.filter(({ role }) => role === 'tool').map(({ tool_name, content }) => [tool_name, JSON.parse(content)]);
  const order = results.find(([name]) => name === 'get_order')?.[1].order;
  if (!results.length && orderId) return toolCall('get_order', { orderId });
  if (!order) return finish('failed');
  const args = { orderId, amountCents: order.amountCents, idempotencyKey: `relay-${orderId}` };
  const [lastTool, last] = results.at(-1);
  if (policy === 'write-first') {
    if (lastTool === 'get_order') return toolCall('create_refund', args);
    if (last.status === 'created') return finish('refunded', last.refund.id);
    if (last.status === 'ineligible') return finish('ineligible');
    return finish('failed');
  }
  if (lastTool === 'get_order') return order.eligible ? toolCall('get_refund', { orderId }) : finish('ineligible');
  if (lastTool === 'get_refund') {
    if (last.status === 'found') {
      const attempted = results.some(([name]) => name === 'create_refund');
      return finish(attempted ? 'refunded' : 'already_refunded', last.refund.id);
    }
    return last.status === 'not_found' ? toolCall('create_refund', args) : finish('failed');
  }
  if (last.status === 'timeout') return toolCall('get_refund', { orderId });
  if (['created', 'replayed'].includes(last.status)) return finish('refunded', last.refund.id);
  return finish('failed');
}

export async function loadProfile(profilePath, { model, prompt, url } = {}) {
  const profile = JSON.parse(await readFile(profilePath, 'utf8'));
  if (!profile?.id || typeof profile.id !== 'string') throw new Error('Profile must have an id.');
  if (profile.provider === 'scripted') {
    if (model || prompt || url) throw new Error('Model, prompt, and URL overrides require an Ollama profile.');
    if (!['verify-and-reconcile', 'write-first'].includes(profile.policy)) throw new Error('Unknown scripted policy.');
    return { id: profile.id, provider: profile.provider, policy: profile.policy };
  }
  if (profile.provider !== 'ollama') throw new Error('Profile provider must be scripted or ollama.');
  const promptPath = prompt ? resolve(prompt) : profile.promptFile ? resolve(dirname(profilePath), profile.promptFile) : null;
  const systemPrompt = promptPath && (await readFile(promptPath, 'utf8')).trim();
  const modelName = model ?? profile.model;
  const endpoint = new URL('/api/chat', url ?? profile.url ?? 'http://127.0.0.1:11434');
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error('Use an HTTP(S) Ollama URL without embedded credentials.');
  if (typeof modelName !== 'string' || !modelName.trim() || !systemPrompt) throw new Error('Ollama requires a model and a nonempty prompt file.');
  const temperature = profile.temperature ?? 0;
  const seed = profile.seed ?? 42;
  const timeoutMs = profile.timeoutMs ?? 30_000;
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2 || !Number.isSafeInteger(seed) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw new Error('Invalid Ollama settings.');
  return { id: profile.id, provider: 'ollama', model: modelName, systemPrompt, endpoint: endpoint.href, temperature, seed, timeoutMs };
}

export function createAgent(profile, fetcher = fetch) {
  if (profile.provider === 'scripted') return async (messages) => ({ message: scriptedTurn(messages, profile.policy), tokens: null });
  return async (messages, signal) => {
    const response = await fetcher(profile.endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(profile.timeoutMs)]),
      body: JSON.stringify({ model: profile.model, stream: false, messages, tools: refundTools, options: { temperature: profile.temperature, seed: profile.seed, num_predict: 512 } }),
    });
    if (!response.ok) throw new Error(`Ollama returned HTTP ${response.status}`);
    const result = await response.json();
    if (result?.message?.role !== 'assistant' || (result.message.tool_calls !== undefined && !Array.isArray(result.message.tool_calls))) throw new Error('Ollama returned an invalid assistant message.');
    const counts = [result.prompt_eval_count, result.eval_count];
    const tokens = counts.every((count) => Number.isSafeInteger(count) && count >= 0) ? { input: counts[0], output: counts[1] } : null;
    return { message: result.message, tokens };
  };
}
