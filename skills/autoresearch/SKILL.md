---
name: autoresearch
description: >-
  Run, control, monitor, or parallelize autonomous optimization experiment loops in Google Antigravity.
  Use when the user asks to "run autoresearch", "optimize X in a loop", "pause/resume/finalize/export autoresearch",
  or check experiment status.
---

# Autoresearch for Antigravity

Autonomous experiment loop: try an idea, measure it, keep what works, discard what doesn't, repeat.

## MCP Tools

Always pass `cwd` set to the active workspace root path:

- `init_experiment` — configure session (`name`, `metric_name`, `metric_unit`, `direction`). Writes config header to `.auto/log.jsonl` and sets loop phase to `running`.
- `run_experiment` — runs `.auto/measure.sh` (default) + `.auto/checks.sh`, parses `METRIC`/`TIMING`, decides `keep`/`discard`/`crash`/`checks_failed`, commits or reverts in `git` or `jj` while preserving `.auto/`, updates `.auto/dashboard.md`, and fires `.auto/hooks/{after,before}.sh`.
- `autoresearch_status` — compact status card (phase, baseline, best, confidence, latest run).
- `autoresearch_control` — lifecycle actions: `pause`, `resume`, `stop`, `finalize`, `clear`.
- `autoresearch_export` — writes `.auto/dashboard.md` (with Mermaid `xychart-beta` chart) and starts a live SSE browser dashboard server.
- `autoresearch_summary` — deterministic lossless summary of persisted `.auto/` state for context recovery or `/compact`.

## Routing User Intents

| User request | Action |
|---|---|
| Start a new optimization loop | Read `autoresearch-create` (`../autoresearch-create/SKILL.md`), call `init_experiment` first, write `.auto/prompt.md` and `.auto/measure.sh`, then loop with `run_experiment`. |
| Resume an existing session | Call `autoresearch_summary`, call `autoresearch_control(action="resume")` if paused, then continue calling `run_experiment`. |
| Pause / stop / clear | Call `autoresearch_control(action="pause" | "stop" | "clear")`. |
| Check progress / dashboard | Call `autoresearch_status` or `autoresearch_export`. |
| Finalize into clean PR branches | Call `autoresearch_control(action="finalize")`, then read `autoresearch-finalize` (`../autoresearch-finalize/SKILL.md`). |
| Add before/after iteration hooks | Read `autoresearch-hooks` (`../autoresearch-hooks/SKILL.md`). |

## Antigravity-Native Capabilities

### 1. Autonomous Continuation (`Stop` Hook + `/goal`)
The plugin's `Stop` hook automatically continues the loop when `phase === "running"` and an experiment was logged in the turn. It pauses automatically on user cancellation, errors, `maxIterations`, or `maxConsecutiveFailures`. For unattended overnight runs, users can also combine this with Antigravity's `/goal` slash command.

### 2. Live Inline Progress & Artifacts
- `SessionStart` injects a lossless state summary and an inline status card (`user_markdown`).
- `PostInvocation` renders a compact inline progress card whenever new runs are logged, adding zero tokens to model context.
- `.auto/dashboard.md` is refreshed on every run with a Mermaid `xychart-beta` metric progression chart and experiment table.

### 3. Parallel Hypothesis Exploration (`invoke_subagent`)
When stuck on a plateau or facing 2-3 orthogonal architectural hypotheses, fan out parallel prototype workers using `invoke_subagent` with `Workspace: "share"` (isolated working copy sharing the repo):
1. **Pause the main loop first** (`autoresearch_control(cwd=..., action="pause", reason="parallel exploration")`) so subagents in shared workspaces do not trigger `Stop` hook continuation or race on `.auto/state.json`.
2. Spawn 2-3 `self` subagents with `Workspace: "share"`, each testing one distinct hypothesis against `.auto/measure.sh` and reporting its metric delta + patch summary.
3. Graft only the winning idea into the main workspace, resume (`autoresearch_control(action="resume")`), and verify it through `run_experiment` so `.auto/log.jsonl` stays authoritative and linear.

### 4. Dual VCS (`jj` and `git`)
The runner auto-detects `.jj/` (Jujutsu) or `.git/` and automatically commits kept code changes, reverts non-kept changes while preserving `.auto/`, and records `.auto/` learnings after every run.
