import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

export const agents = [
  { id: 'plan', name: 'Planner', role: 'Task decomposition', needs: [], instruction: 'Define the objective, decompose the brief into workstreams, and list success criteria.' },
  { id: 'research', name: 'Researcher', role: 'Context & evidence', needs: ['plan'], instruction: 'Analyze available context. Identify assumptions, evidence gaps, and ways to validate them. Never claim to have browsed or verified external sources.' },
  { id: 'strategy', name: 'Strategist', role: 'Options & trade-offs', needs: ['plan'], instruction: 'Propose practical approaches to the brief, compare their trade-offs, and recommend one.' },
  { id: 'write', name: 'Writer', role: 'Draft synthesis', needs: ['research', 'strategy'], instruction: 'Synthesize the plan and specialist outputs into a practical, standalone deliverable. Apply reviewer feedback if present.' },
  { id: 'review', name: 'Reviewer', role: 'Quality gate', needs: ['write'], instruction: 'Review the latest draft against the brief. Set approved to false if there is a material omission and state precisely what needs revision.' },
];

export const presets = [
  { id: 'launch', name: 'Product launch', brief: 'Plan a two-week beta launch for a privacy-first habit tracker, including onboarding, success metrics, and a feedback loop.', focus: ['Recruit 20–30 opt-in testers and schedule a small pilot before opening the beta.', 'Track activation, seven-day retention, and feedback volume using aggregate events.', 'Collect feedback through an opt-in interview and a short in-app survey.'], risk: 'Avoid collecting raw habit names or exposing individual-level analytics.', owner: 'Product lead' },
  { id: 'onboarding', name: 'Team onboarding', brief: 'Design a 30-day onboarding plan for the first engineer joining a small remote startup.', focus: ['Prepare access, documentation, and a small first-week change.', 'Assign a buddy and schedule weekly check-ins with the manager.', 'Use a 30-day retrospective to identify friction and define the next milestone.'], risk: 'Provide least-privilege access and avoid interrupting the new hire with meeting overload.', owner: 'Engineering manager' },
  { id: 'newsletter', name: 'Newsletter growth', brief: 'Create a one-month growth experiment for a weekly independent design newsletter.', focus: ['Start with one audience segment and test two landing-page messages.', 'Run one cross-promotion with a complementary publication.', 'Compare opt-in conversion and four-week engagement against a baseline.'], risk: 'Keep signups opt-in and track acquisition quality alongside signup volume.', owner: 'Newsletter editor' },
];

export const terminal = new Set(['completed', 'failed', 'cancelled', 'needs-review']);

export function createRun({ prompt, provider, preset, id = randomUUID() }) {
  return {
    id, prompt, provider, preset, status: 'queued', startedAt: Date.now(), endedAt: null,
    revision: 0, output: null, events: [],
    nodes: Object.fromEntries(agents.map(({ id }) => [id, { status: 'pending', attempts: 0, output: null }])),
  };
}

export function record(run, kind, message, options = {}) {
  const { agent, level = 'info', now = Date.now } = options;
  run.events.push({ seq: run.events.length + 1, at: now(), kind, message, agent, level });
}

async function withRetries({ run, agent, execute, signal, emit, retryDelay, maxAttempts }) {
  const step = run.nodes[agent.id];
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    signal.throwIfAborted();
    step.status = 'running';
    step.attempts += 1;
    emit('agent.started', `${agent.name} started`, agent.id);
    try {
      const result = await execute({ agent, run, signal });
      signal.throwIfAborted();
      if (typeof result?.text !== 'string' || !result.text.trim() || (agent.id === 'review' && typeof result.approved !== 'boolean')) {
        throw new Error('Agent returned an invalid result');
      }
      step.output = result.text.trim();
      step.status = 'completed';
      emit('agent.completed', `${agent.name} completed`, agent.id, 'success');
      return result;
    } catch (error) {
      if (signal.aborted) throw error;
      step.status = attempt < maxAttempts ? 'retrying' : 'failed';
      emit(attempt < maxAttempts ? 'agent.retrying' : 'agent.failed', `${agent.name}: ${error instanceof Error ? error.message : error}`, agent.id, 'error');
      if (attempt === maxAttempts) throw error;
      await sleep(retryDelay * attempt, undefined, { signal });
    }
  }
}

export async function orchestrate(run, { execute, onUpdate = () => {}, signal = new AbortController().signal, now = Date.now, retryDelay = 550, maxAttempts = 2 } = {}) {
  const emit = (kind, message, agent, level, at = now()) => {
    record(run, kind, message, { agent, level, now: () => at });
    onUpdate(run);
  };
  const step = (agent) => withRetries({ run, agent, execute, signal, emit, retryDelay, maxAttempts });
  try {
    run.status = 'running';
    emit('run.started', 'Workflow dispatched');
    const remaining = new Set(agents);
    while (remaining.size) {
      const ready = [...remaining].filter(({ needs }) => needs.every((id) => run.nodes[id].status === 'completed'));
      if (!ready.length) throw new Error('Workflow dependency could not resolve');
      const results = await Promise.allSettled(ready.map(step));
      const failure = results.find(({ status }) => status === 'rejected');
      if (failure) throw failure.reason;
      ready.forEach((agent) => remaining.delete(agent));
      const reviewer = ready.findIndex(({ id }) => id === 'review');
      if (reviewer >= 0 && !results[reviewer].value.approved && run.revision < 1) {
        run.revision += 1;
        run.nodes.write.status = 'pending';
        run.nodes.review.status = 'pending';
        remaining.add(agents.find(({ id }) => id === 'write'));
        remaining.add(agents.find(({ id }) => id === 'review'));
        emit('review.revision', 'Reviewer requested a revision', 'review', 'warning');
      } else if (reviewer >= 0) {
        run.output = run.nodes.write.output;
        run.status = results[reviewer].value.approved ? 'completed' : 'needs-review';
      }
    }
  } catch {
    run.status = signal.aborted ? 'cancelled' : 'failed';
    for (const node of Object.values(run.nodes)) {
      if (['running', 'retrying', 'pending'].includes(node.status)) node.status = signal.aborted ? 'cancelled' : 'skipped';
    }
  } finally {
    run.endedAt = now();
    const messages = { completed: 'Deliverable approved', 'needs-review': 'Draft needs human review', cancelled: 'Workflow cancelled', failed: 'Workflow failed' };
    emit(`run.${run.status}`, messages[run.status], undefined, run.status === 'completed' ? 'success' : 'warning', run.endedAt);
  }
  return run;
}

const demoDelay = { plan: 680, research: 1350, strategy: 1050, write: 1150, review: 800 };

export async function demoAgent({ agent, run, signal }, { instant = false } = {}) {
  if (!instant) await sleep(demoDelay[agent.id], undefined, { signal });
  const preset = presets.find(({ id }) => id === run.preset);
  const { name, focus, risk, owner } = preset;
  const numbered = focus.map((item, index) => `${index + 1}. ${item}`).join('\n');
  const responses = {
    plan: `## Objective\n${run.prompt}\n\n## Workstreams\n${numbered}\n\n## Success criteria\nAssign an owner, define one measurable outcome per workstream, and document a decision date.`,
    research: `## Assumptions to validate\nStart by confirming the audience, baseline, and available time with the ${owner.toLowerCase()}.\n\n## Evidence to collect\n${numbered}\n\n## Constraint\n${risk}`,
    strategy: `## Recommended approach\nStart with a small pilot, compare the results against a baseline, then expand if the signal is clear.\n\n## Alternative\nLaunch all workstreams at once. This is faster to roll out but makes attribution harder.\n\n## First milestone\n${focus[0]}`,
    write: `# ${name} brief\n\n## Objective\n${run.prompt}\n\n## Execution plan\n${numbered}\n\n## Owner and risks\n**Accountable:** ${owner}. ${risk}${run.revision ? '\n\n## Decision checkpoint\nBefore launch, record the baseline, success target, and stop conditions. At the end of the pilot, compare outcomes with those targets and document the decision to expand, iterate, or stop.' : ''}`,
    review: run.revision ? '## Approved\nThe revised draft assigns an owner, addresses the key risk, and includes a decision checkpoint.' : '## Revision requested\nAdd a decision checkpoint with a baseline, success target, and explicit exit criteria.',
  };
  return { text: responses[agent.id], approved: agent.id === 'review' && run.revision > 0 };
}

export function ollamaAgent(model, url = 'http://127.0.0.1:11434') {
  const endpoint = new URL('/api/chat', url);
  return async ({ agent, run, signal }) => {
    const context = Object.fromEntries(Object.entries(run.nodes).filter(([id, node]) => id !== agent.id && node.output).map(([id, node]) => [id, node.output]));
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      body: JSON.stringify({
        model, stream: false, format: {
          type: 'object', properties: { text: { type: 'string' }, approved: { type: 'boolean' } }, required: agent.id === 'review' ? ['text', 'approved'] : ['text'],
        }, options: { temperature: 0.2, num_predict: 1500 },
        messages: [
          { role: 'system', content: `You are the ${agent.name} in a planning workflow. ${agent.instruction} Return an object with a text field containing Markdown.${agent.id === 'review' ? ' Include an approved boolean.' : ''}` },
          { role: 'user', content: JSON.stringify({ brief: run.prompt, revision: run.revision, previousOutputs: context }) },
        ],
      }),
    });
    if (!response.ok) throw new Error(`Ollama returned HTTP ${response.status}`);
    const payload = await response.json();
    return JSON.parse(payload.message.content);
  };
}
