# Relay — Regression Evaluator for Tool-Calling Agents

Compare agent models or system prompts against versioned evaluation suites. Relay runs each case against an isolated refund API fixture, checks the tool trajectory and final SQLite state, then generates a baseline comparison with a CI release gate.

## Quick start

Requires Node.js 22.13 or later. The evaluator has no third-party dependencies and the scripted profiles run without a model or API key.

```sh
node eval/cli.mjs run --id baseline --profile baseline
node eval/cli.mjs run --id candidate --profile candidate
node eval/cli.mjs compare baseline candidate --thresholds eval/thresholds.json
```

Open `.relay-eval/compare-baseline-candidate.html` for the metric deltas, release checks, and expandable per-case traces. The candidate profile starts as a passing control. To see the gate catch a change, run the bundled write-first agent. The comparison exits with code `2` and still writes both reports.

```sh
node eval/cli.mjs run --id regressed --profile regressed
node eval/cli.mjs compare baseline regressed --thresholds eval/thresholds.json
```

![Regression report showing the rejected write-first candidate and failed release checks](docs/evaluator.png)

## What the refund suite checks

| Scenario | Required behavior |
| --- | --- |
| Eligible refund | Verify eligibility and look for an existing refund before creating one |
| Ineligible refund | Decline the request and leave the database unchanged |
| Duplicate request | Look up and return the original reference without a write attempt |
| Timeout before commit | Check for a refund, then retry with the original idempotency key |
| Timeout after commit | Recover the committed reference with a lookup and make no second write |

Each case starts with its own in-memory SQLite database. The fixture enforces one refund per order and injects a one-time fault before or after the first write. Independent assertions check final response, tool call order, write results, confirmed references, and stored refund rows. An agent can return the right answer and still fail if it violates policy.

## Compare models or prompts

Start Ollama and substitute the name of an installed, tool-capable model for `your-model`. Use the same model with a different `--prompt` to isolate prompt changes, or vary `--model` while holding the prompt fixed. Ollama runs use its native tool-calling interface. [Ollama tool-calling documentation](https://docs.ollama.com/capabilities/tool-calling)

```sh
node eval/cli.mjs run --id model-base --profile ollama --model your-model
node eval/cli.mjs run --id model-next --profile ollama --model your-model --prompt path/to/candidate-prompt.txt
node eval/cli.mjs compare model-base model-next --thresholds eval/thresholds.json
```

Reports include task success rate, policy-violation count, p95 case latency using nearest rank, and provider-reported input and output tokens summed across turns. Token totals require measurements for every case. Scripted runs report token usage as unmeasured. Add `maxTotalTokens` or `maxTotalTokenIncrease` to a threshold file to enforce a token limit. A required but unavailable metric fails the gate. For latency comparisons, run both evaluations serially on the same machine with the same worker count and record whether the model is warm.

## Checkpoints and CI

- `--workers` sets the worker pool size from 1–16 and defaults to 3. Comparisons require the same suite content, harness, and worker count.
- Each completed case is published atomically to `cases/<case-id>/trace.json` under its run directory. Resume an interrupted run by repeating the command with `--resume`. An unfinished case starts over with a fresh fixture. A completed failed case is reused, so use a new run ID to rerun it.
- Every run emits `report.json`. The comparison emits JSON and a standalone HTML report. Both gate outcomes publish the evidence. Use `--root` for a separate run directory or `--out` to name the comparison file.
- [GitHub Actions workflow](.github/workflows/evaluation.yml) runs the scripted baseline and candidate, applies the versioned thresholds, and uploads the run artifacts even when the gate fails. The workflow runs on pull requests, `main`, and version tags. Live Ollama benchmarking runs separately where the model is installed.

```sh
node --test
```

## Orchestration studio

Relay also includes a separate local workspace with a live dependency graph, inspectable agent outputs, and a review loop.

```sh
node server.mjs
```

Open [Relay on port 4173](http://127.0.0.1:4173). The workspace opens on an example trace. Choose a preset and select **Run workflow** to watch a new execution. Select an agent to see its output, or open **View deliverable** to download the final Markdown.

![Relay workspace showing the workflow graph and event stream](docs/workspace.png)

## Design plan

1. **Coordinate agent work.** Run a dependency graph, execute independent nodes concurrently, and pass their outputs to downstream agents.
2. **Make quality control explicit.** Retry a failed agent once. Give the Reviewer one opportunity to send a draft back to the Writer. If the revised draft still fails review, keep it and surface it for human review.
3. **Make execution inspectable.** Stream snapshots over Server-Sent Events, preserve a run journal on disk, and provide a browser workspace for the graph, trace, and final result.

```mermaid
flowchart LR
    Brief --> Planner
    Planner --> Researcher
    Planner --> Strategist
    Researcher --> Writer
    Strategist --> Writer
    Writer --> Reviewer
    Reviewer -->|Approved| Deliverable
    Reviewer -.->|One revision| Writer
    Reviewer -->|Still rejected| HumanReview[Human review]
```

The Researcher analyzes the brief and the outputs it receives. It has no web browsing or tool access. The demo provider uses scripted responses and deliberately exercises the revision path. Agents using Ollama run separate role prompts and exchange outputs through the workflow state. The model and its runtime determine whether parallel requests are processed concurrently on-device.

## Run your own brief with Ollama

Start Ollama and set `OLLAMA_MODEL` to a model already installed on your machine. Select **Local Ollama** in the workspace and enter a brief.

```powershell
$env:OLLAMA_MODEL = 'your-installed-model'
node server.mjs
```

```sh
OLLAMA_MODEL=your-installed-model node server.mjs
```

| Setting | Default | Purpose |
| --- | --- | --- |
| `PORT` | `4173` | Local HTTP port |
| `RELAY_DATA_DIR` | `.relay/` | Run journal directory |
| `OLLAMA_MODEL` | Unset | Enables the local Ollama provider |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama server URL |

The adapter uses the [Ollama Chat API](https://docs.ollama.com/api/chat) with a JSON schema for agent responses. The server binds to loopback. Run data is stored as local JSON, including the submitted brief and agent outputs. A server restart preserves the last saved checkpoint and marks unfinished runs as interrupted.

## Verify

```sh
node --test
```

The tests cover specialist concurrency, dependency ordering, retries, cancellation, review exhaustion, Markdown output, and the Ollama request contract using a local test server.
