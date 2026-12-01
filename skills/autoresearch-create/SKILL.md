---
name: autoresearch-create
description: >-
  Set up and start a new autonomous experiment loop for any optimization target.
  Use when asked to "set up autoresearch for X", "start experiments", or "optimize X in a loop"
  when .auto/prompt.md does not yet exist.
---

# Autoresearch Create

Set up a reproducible `.auto/` experiment harness and start the autonomous optimization loop immediately.

## Session Layout (`.auto/`)

| File | Purpose |
|---|---|
| `.auto/prompt.md` | Living session playbook (objective, metrics, scope, constraints, what's been tried) |
| `.auto/measure.sh` | Executable benchmark script emitting `METRIC <name>=<number>` lines |
| `.auto/log.jsonl` | Append-only experiment log (managed by MCP tools) |
| `.auto/state.json` | Loop lifecycle state shared with Antigravity hooks (managed by MCP tools) |
| `.auto/dashboard.md` | Auto-updated Markdown dashboard with Mermaid chart (managed by MCP tools) |
| `.auto/ideas.md` | Optional backlog of promising ideas to try later |
| `.auto/checks.sh` | Optional correctness gate (tests, types, lint) — failures block `keep` |
| `.auto/config.json` | Optional config (`workingDir`, `maxIterations`, `maxConsecutiveFailures`, `maxAutoResumeTurns`) |
| `.auto/hooks/{before,after}.sh` | Optional executable iteration hooks |

## Setup Sequence

1. **Clarify or infer** the Goal, Primary Metric (`metric_name`, `metric_unit`, `direction: "lower" | "higher"`), Files in Scope, and Constraints.
2. **Call `init_experiment` immediately** (passing `cwd`) before lengthy exploration or editing. Never hand-write `.auto/log.jsonl`.
3. **Inspect enough code** to write a fast, representative `.auto/measure.sh` (`chmod +x`) and `.auto/prompt.md` (and `.auto/checks.sh` if correctness checks are required).
   - For fast noisy benchmarks (< 5s), run multiple iterations inside `.auto/measure.sh` and emit the median so marginal confidence stabilizes quickly.
   - Emit `METRIC <primary_name>=<number>` on stdout, plus any secondary `METRIC <name>=<number>` lines.
   - Optionally emit `TIMING start <phase>` / `TIMING end <phase>` (avoid reserved names `run_experiment`, `checks`, `agent/other`).
4. **Establish the baseline** by calling `run_experiment(cwd=..., description="baseline")`.
   - Crashes and check failures are logged and auto-reverted; they never establish the baseline.
   - If the script exits 0 without emitting `METRIC <primary>=<number>`, fix the script and re-run.
5. **Optimize continuously** relative to the baseline using `run_experiment`.

## `.auto/prompt.md` Template

```markdown
# Autoresearch: <goal>

## Objective
<What is being optimized and the representative workload.>

## Metrics
- **Primary**: <name> (<unit>, lower/higher is better)
- **Secondary**: <name>, <name>

## How to Run
`./.auto/measure.sh` — emits `METRIC name=number` lines.

## Files in Scope
- <file>: <role>

## Off Limits
- <files/constraints not to touch>

## Constraints
- <tests must pass, no new deps, etc.>

## What's Been Tried
- <Keep updated with wins, dead ends, and assumptions.>
```

## Loop Discipline

- **Primary metric is king.** Better → `keep`; worse/equal → `discard` (use `keep_on_tie: true` for simplifications).
- **Capture structured learnings.** Pass `hypothesis`, `prev_learning`, `revisits_run`, and `asi` to `run_experiment` so knowledge survives reverts and `/compact`.
- **Watch marginal confidence.** When `run_experiment` warns `< 1.0× noise floor`, consider a verification rerun before building on a noisy win.
- **Avoid thrashing.** Append complex ideas to `.auto/ideas.md`. If stuck on a plateau, step back, profile deeper, or use Antigravity's `invoke_subagent(..., Workspace: "share")` to test 2-3 orthogonal hypotheses in parallel.
- **Keep going** until `maxIterations` is reached or the user pauses/finalizes.
