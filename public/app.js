const $ = (id) => document.getElementById(id);
const icons = {
  relay: '<path d="M3 15h5l3-9 3 12 2-6h5"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  history: '<path d="M3 12a9 9 0 1 1 2 5.7M3 5v7h7m2-5v5l3 2"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5zm-9 9 9 5 9-5M3 16l9 5 9-5"/>',
  bolt: '<path d="m13 2-9 12h7l-1 8 10-12h-7z"/>',
  cpu: '<rect x="5" y="5" width="14" height="14" rx="3"/><rect x="9" y="9" width="6" height="6" rx="1"/><path d="M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3"/>',
  play: '<path d="m8 5 12 7-12 7z" fill="currentColor" stroke="none"/>',
  graph: '<rect x="2" y="9" width="5" height="6" rx="1"/><rect x="17" y="2" width="5" height="6" rx="1"/><rect x="17" y="16" width="5" height="6" rx="1"/><path d="M7 12h5m5-7h-3a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h3"/>',
  branch: '<circle cx="6" cy="5" r="2"/><circle cx="18" cy="6" r="2"/><circle cx="6" cy="19" r="2"/><path d="M6 7v10m0-2a4 4 0 0 1 4-4h5a3 3 0 0 0 3-3"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/>',
  arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  activity: '<path d="M2 12h5l3-7 4 14 3-7h5"/>',
  expand: '<path d="M8 4H4v4m12-4h4v4M4 16v4h4m12-4v4h-4"/>',
  terminal: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m7 9 3 3-3 3m6 0h4"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  plan: '<rect x="5" y="4" width="14" height="16" rx="2"/><path d="M9 9h6m-6 4h6m-6 4h3"/>',
  research: '<circle cx="10" cy="10" r="6"/><path d="m14.5 14.5 5 5"/>',
  strategy: '<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5z"/>',
  write: '<path d="m4 20 4.4-1 11-11a2.4 2.4 0 0 0-3.4-3.4l-11 11L4 20Zm10-13 3.5 3.5"/>',
  review: '<path d="M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11Z"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  check: '<path d="m5 12 5 5 9-10"/>',
  dot: '<circle cx="12" cy="12" r="2.5" fill="currentColor" stroke="none"/>',
  alert: '<path d="M12 8v5m0 3h.01M10.3 4.7 3 17a2 2 0 0 0 1.7 3h14.6a2 2 0 0 0 1.7-3L13.7 4.7a2 2 0 0 0-3.4 0Z"/>',
  repeat: '<path d="M4 12a8 8 0 1 1 2.3 5.7M4 5v7h7"/>',
  download: '<path d="M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4"/>',
};

function icon(name) {
  return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name] ?? icons.dot}</svg>`;
}

function el(tag, className, content) {
  const result = document.createElement(tag);
  if (className) result.className = className;
  if (content !== undefined) result.textContent = content;
  return result;
}

for (const target of document.querySelectorAll('[data-icon]')) target.insertAdjacentHTML('afterbegin', icon(target.dataset.icon));

const finalStates = new Set(['completed', 'cancelled', 'failed', 'needs-review']);
const stateIcons = { completed: 'check', running: 'activity', failed: 'alert', retrying: 'repeat', cancelled: 'close' };
const nodeElements = new Map();
let config, currentRun, source, inspected, selection = 0;

async function request(path, options) {
  const response = await fetch(path, options);
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || 'The request failed.');
  return payload;
}

function message(text, error = false) {
  const target = $('form-message');
  target.textContent = text;
  target.hidden = !text;
  target.classList.toggle('error', error);
}

function syncForm({ usePreset = false } = {}) {
  const demo = $('provider').value === 'demo';
  const preset = config.presets.find(({ id }) => id === $('preset').value);
  $('brief').readOnly = demo;
  $('preset').parentElement.hidden = !demo;
  if (demo || usePreset) $('brief').value = preset?.brief ?? '';
  message('');
}

function buildNodes() {
  for (const agent of config.agents) {
    const node = el('button', 'node pending');
    node.type = 'button';
    node.dataset.id = agent.id;
    const glyph = el('span', 'node-icon');
    glyph.innerHTML = icon(agent.id);
    const state = el('span', 'node-state');
    state.innerHTML = icon('dot');
    const copy = el('span', 'node-copy');
    copy.append(el('strong', '', agent.name), el('small', '', agent.role));
    node.append(glyph, state, copy);
    node.addEventListener('click', () => inspectAgent(agent.id));
    $('graph-grid').append(node);
    nodeElements.set(agent.id, { node, state });
  }
}

function drawEdges() {
  if (!config) return;
  const canvas = $('edges');
  const bounds = canvas.getBoundingClientRect();
  if (!bounds.width) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(bounds.width * ratio);
  canvas.height = Math.round(bounds.height * ratio);
  const ctx = canvas.getContext('2d');
  ctx.scale(ratio, ratio);
  ctx.lineWidth = 1.5;
  const vertical = matchMedia('(max-width: 550px)').matches;

  for (const agent of config.agents) {
    for (const dependency of agent.needs) {
      const from = nodeElements.get(dependency).node.getBoundingClientRect();
      const to = nodeElements.get(agent.id).node.getBoundingClientRect();
      // Draw along the primary axis and swap coordinates for the mobile layout.
      const transpose = (x, y) => vertical ? [y, x] : [x, y];
      const [x1, y1] = vertical ? [from.bottom - bounds.top, from.left + from.width / 2 - bounds.left] : [from.right - bounds.left, from.top + from.height / 2 - bounds.top];
      const [x2, y2] = vertical ? [to.top - bounds.top, to.left + to.width / 2 - bounds.left] : [to.left - bounds.left, to.top + to.height / 2 - bounds.top];
      const offset = (x2 - x1) / 2;
      const complete = currentRun?.nodes[dependency].status === 'completed';
      const active = currentRun?.nodes[agent.id].status === 'running';
      ctx.strokeStyle = active ? '#b492ff' : complete ? '#74669c' : '#4c435f';
      ctx.setLineDash(complete ? [] : [3, 4]);
      ctx.beginPath();
      ctx.moveTo(...transpose(x1, y1));
      ctx.bezierCurveTo(...transpose(x1 + offset, y1), ...transpose(x2 - offset, y2), ...transpose(x2 - 2, y2));
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(...transpose(x2 - 7, y2 - 3));
      ctx.lineTo(...transpose(x2 - 2, y2));
      ctx.lineTo(...transpose(x2 - 7, y2 + 3));
      ctx.stroke();
    }
  }
}

function renderElapsed() {
  if (!currentRun) return;
  const seconds = Math.max(0, ((currentRun.endedAt ?? Date.now()) - currentRun.startedAt) / 1000);
  $('metric-time').textContent = seconds < 60 ? `${seconds.toFixed(1)}s` : `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
}

function renderEvents(target, events) {
  target.replaceChildren(...events.map((event) => {
    const row = el('li', `event ${event.level}`);
    const glyph = el('span', 'event-icon');
    const glyphName = { success: 'check', warning: 'repeat', error: 'alert' }[event.level] ?? 'activity';
    glyph.innerHTML = icon(glyphName);
    const offset = Math.max(0, (event.at - currentRun.startedAt) / 1000);
    const time = el('time', '', `+${offset.toFixed(1)}s`);
    time.dateTime = new Date(event.at).toISOString();
    row.append(glyph, el('strong', '', event.message), time);
    return row;
  }));
}

function render(run) {
  currentRun = run;
  const status = run.status.replace('-', ' ');
  $('run-status').className = `run-pill ${run.status}`;
  $('run-status').lastElementChild.textContent = status;
  $('graph-run').textContent = run.id === 'example' ? 'EXAMPLE RUN' : `RUN ${run.id.slice(0, 8).toUpperCase()}`;
  $('metric-agents').textContent = `${Object.values(run.nodes).filter(({ status: state }) => state === 'completed').length} / ${config.agents.length}`;
  $('metric-revisions').textContent = run.revision;
  $('event-count').textContent = `${run.events.length} events`;
  $('trace-label').textContent = finalStates.has(run.status) ? 'LATEST EVENTS' : 'LIVE EVENTS';
  $('activity-source').lastChild.textContent = run.id === 'example' ? 'Built-in sample trace' : run.provider === 'demo' ? 'Deterministic demo' : `Ollama · ${config.model ?? 'Local model'}`;
  $('result-button').hidden = !run.output;
  $('cancel-button').hidden = finalStates.has(run.status);
  for (const { id, name } of config.agents) {
    const { node, state } = nodeElements.get(id);
    const agent = run.nodes[id];
    node.className = `node ${agent.status}`;
    node.setAttribute('aria-label', `${name}, ${agent.status}. Inspect output`);
    node.title = `${name} · ${agent.status}`;
    state.innerHTML = icon(stateIcons[agent.status] ?? 'dot');
  }
  renderElapsed();
  renderEvents($('timeline'), run.events.slice(-6).reverse());
  drawEdges();
  if ($('dialog').open && inspected && inspected.run === run.id) renderInspector(inspected.agent);
}

function attach(run) {
  source?.close();
  $('cancel-button').disabled = false;
  render(run);
  if (finalStates.has(run.status)) return;
  const stream = new EventSource(`/api/runs/${run.id}/events`);
  source = stream;
  stream.addEventListener('snapshot', (event) => {
    if (source !== stream) return;
    const updated = JSON.parse(event.data);
    render(updated);
    if (finalStates.has(updated.status)) stream.close();
  });
  stream.addEventListener('error', () => {
    if (source !== stream || finalStates.has(currentRun.status)) return;
    $('activity-source').lastChild.textContent = 'Reconnecting to event stream…';
  });
}

function dialog(label, title) {
  inspected = undefined;
  $('dialog-label').textContent = label;
  $('dialog-title').textContent = title;
  $('dialog-body').replaceChildren();
  $('dialog-footer').replaceChildren();
  $('dialog-footer').hidden = true;
  if (!$('dialog').open) $('dialog').showModal();
  return $('dialog-body');
}

function inlineMarkdown(target, line) {
  for (const part of line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)) {
    if (part.startsWith('**') && part.endsWith('**')) target.append(el('strong', '', part.slice(2, -2)));
    else if (part.startsWith('`') && part.endsWith('`')) target.append(el('code', '', part.slice(1, -1)));
    else target.append(part);
  }
}

function markdown(target, text) {
  let list;
  for (const line of text.split('\n')) {
    const item = /^(\d+\.\s+|[-*]\s+)(.+)$/.exec(line);
    if (item) {
      const type = /\d/.test(item[1]) ? 'ol' : 'ul';
      if (list?.localName !== type) { list = el(type); target.append(list); }
      const entry = el('li');
      inlineMarkdown(entry, item[2]);
      list.append(entry);
      continue;
    }
    list = undefined;
    if (!line.trim()) continue;
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    const block = el(heading ? (heading[1].length === 1 ? 'h3' : 'h4') : 'p');
    inlineMarkdown(block, heading ? heading[2] : line);
    target.append(block);
  }
}

function renderInspector(id) {
  const { status, attempts, output } = currentRun.nodes[id];
  const body = $('dialog-body');
  body.replaceChildren(el('p', '', `${status[0].toUpperCase()}${status.slice(1)} · ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}`));
  if (output) markdown(body, output);
  else body.append(el('p', 'empty-state', 'This agent has no output yet.'));
}

function inspectAgent(id) {
  if (!currentRun) return;
  const agent = config.agents.find((item) => item.id === id);
  dialog(agent.role, agent.name);
  inspected = { run: currentRun.id, agent: id };
  renderInspector(id);
}

$('close-dialog').addEventListener('click', () => $('dialog').close());
$('dialog').addEventListener('click', (event) => {
  if (event.target !== $('dialog')) return;
  const rect = $('dialog').getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) $('dialog').close();
});
$('result-button').addEventListener('click', () => {
  const run = currentRun;
  const body = dialog(run.status === 'completed' ? 'Approved output' : 'Awaiting human review', 'Deliverable');
  markdown(body, run.output);
  const button = el('button', 'quiet');
  button.innerHTML = `${icon('download')} Download Markdown`;
  button.addEventListener('click', () => {
    const link = el('a');
    link.href = URL.createObjectURL(new Blob([run.output], { type: 'text/markdown' }));
    link.download = `relay-${run.id.slice(0, 8)}.md`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  });
  $('dialog-footer').append(button);
  $('dialog-footer').hidden = false;
});

$('events-button').addEventListener('click', () => {
  if (!currentRun) return;
  const body = dialog(`${currentRun.events.length} events`, 'Execution trace');
  const trace = el('ol', 'trace-list');
  body.append(trace);
  renderEvents(trace, currentRun.events);
});

$('history-button').addEventListener('click', async () => {
  const body = dialog('Workspace', 'Run history');
  const list = el('div', '', 'Loading runs…');
  body.append(list);
  try {
    const runs = await request('/api/runs');
    list.replaceChildren();
    for (const run of runs) {
      const row = el('button', 'history-row');
      row.type = 'button';
      const label = el('span');
      label.append(el('strong', '', run.prompt), el('small', '', run.id === 'example' ? 'Built-in example' : `${new Date(run.startedAt).toLocaleString()} · ${run.provider}`));
      const state = el('span', `run-pill ${run.status}`, run.status.replace('-', ' '));
      row.append(label, state);
      row.addEventListener('click', async () => {
        const token = ++selection;
        row.disabled = true;
        try {
          const result = await request(`/api/runs/${run.id}`);
          if (token !== selection) return;
          attach(result);
          if (run.provider === 'demo' || config.model) {
            $('provider').value = run.provider;
            if (run.preset) $('preset').value = run.preset;
            syncForm();
            if (run.provider === 'ollama') $('brief').value = run.prompt;
          }
          $('dialog').close();
        } catch (error) { row.after(el('p', 'empty-state', error.message)); }
        finally { row.disabled = false; }
      });
      list.append(row);
    }
  } catch (error) { list.textContent = error.message; }
});

$('architecture-button').addEventListener('click', () => {
  const body = dialog('Workspace', 'Runtime details');
  markdown(body, `## Execution\nThe Planner hands off to the Researcher and Strategist in parallel. The Writer waits for both outputs before drafting. The Reviewer can request one revision, then approves the result or flags it for human review.\n\n## Providers\nDemo mode runs a scripted workflow for each preset. For custom briefs, start with \`OLLAMA_MODEL\` set to an installed local model.\n\n## Traces\nRelay streams run state over Server-Sent Events. Each run stores agent outputs and event history on the server. Transient agent failures get one retry.`);
});
$('workspace-button').addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'auto' }));
$('provider').addEventListener('change', () => syncForm({ usePreset: true }));
$('preset').addEventListener('change', () => syncForm());
$('composer').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('run-button');
  button.disabled = true;
  message('');
  const token = ++selection;
  try {
    const run = await request('/api/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: $('brief').value, provider: $('provider').value, preset: $('preset').value }) });
    if (token === selection) attach(run);
  } catch (error) { message(error.message, true); }
  finally { button.disabled = false; }
});
$('cancel-button').addEventListener('click', async () => {
  const button = $('cancel-button');
  const id = currentRun.id;
  button.disabled = true;
  try { await request(`/api/runs/${id}/cancel`, { method: 'POST' }); }
  catch (error) { if (currentRun.id === id) message(error.message, true); }
  finally { if (currentRun.id === id) button.disabled = false; }
});

async function initialize() {
  try {
    config = await request('/api/config');
    buildNodes();
    const run = await request('/api/runs/example');
    for (const preset of config.presets) $('preset').add(new Option(preset.name, preset.id));
    if (config.model) {
      $('provider').add(new Option('Local Ollama', 'ollama'));
      $('runtime-indicator').lastChild.textContent = ' Ollama configured';
    }
    $('provider').disabled = !config.model;
    $('preset').disabled = false;
    $('run-button').disabled = false;
    syncForm();
    attach(run);
    new ResizeObserver(drawEdges).observe($('graph'));
    setInterval(renderElapsed, 200);
  } catch (error) { message(`Could not load Relay. ${error.message}`, true); }
}

initialize();
