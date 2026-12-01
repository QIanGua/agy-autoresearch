# agy-autoresearch

**Autonomous experiment loop plugin for Google Antigravity** — try an idea, benchmark it, keep improvements, revert regressions, repeat.

Inspired by [davebcn87/pi-autoresearch](https://github.com/davebcn87/pi-autoresearch) and [karpathy/autoresearch](https://github.com/karpathy/autoresearch), rebuilt natively around Antigravity's Plugin, MCP, Lifecycle Hook, Subagent, and Jujutsu (`jj`) / Git capabilities.

---

## Why an Antigravity-Native Design?

| Capability | How `agy-autoresearch` leverages Antigravity |
|---|---|
| **Native Plugin** | Zero runtime npm dependencies (`Node >= 22.18` native TypeScript). Packaged as a standard Antigravity plugin (`plugin.json`, `mcp_config.json`, `hooks.json`, `skills/`, `rules/`). |
| **Eager MCP Tools + Resources** | Stdio MCP server exposes `init_experiment`, `run_experiment`, `autoresearch_status`, `autoresearch_control`, `autoresearch_export`, `autoresearch_summary`, plus `autoresearch://summary` and `autoresearch://dashboard` resources. |
| **Autonomous `Stop` Hook** | Native `hooks.json` `Stop` hook continues the loop automatically after each logged experiment, while safely pausing on user cancellation, errors, `maxIterations`, `maxConsecutiveFailures`, or chat-only turns. Pairs seamlessly with `/goal`. |
| **Inline UI Cards (`user_markdown`)** | `SessionStart` and `PostInvocation` hooks render live experiment status cards inline in Antigravity without polluting the model's context window. |
| **Lossless Context Recovery** | `SessionStart` + `autoresearch_summary` reconstruct deterministic state directly from `.auto/` so fresh sessions or `/compact` resume without losing history. |
| **Live Browser + Markdown Dashboards** | `autoresearch_export` serves a live SSE-updating HTML dashboard (`assets/template.html`) AND writes `.auto/dashboard.md` with a Mermaid `xychart-beta` metric progression chart. |
| **Dual VCS (`jj` + `git`)** | Auto-detects Jujutsu (`.jj/`) or Git (`.git/`). Commits code on `keep`, reverts code on `discard`/`crash`/`checks_failed` while preserving `.auto/`, and commits `.auto/` learnings after every run. |
| **Parallel Hypothesis Exploration** | `skills/autoresearch/SKILL.md` guides fanning out competing hypotheses via `invoke_subagent(..., Workspace: "share")` before grafting winners into the main loop. |

---

## Quick Start

### 1. Install the Plugin

**Recommended (via Antigravity CLI):**

```bash
git clone https://github.com/QIanGua/agy-autoresearch.git
agy plugin validate --strict ./agy-autoresearch
agy plugin install ./agy-autoresearch
agy plugin list
```

**Alternative (local dev symlink):**

```bash
bash scripts/install-plugin.sh
# or
mise run install-plugin
```

This installs `agy-autoresearch` into `~/.gemini/config/plugins/agy-autoresearch` so Antigravity CLI and Antigravity App discover its MCP tools, lifecycle hooks, skills, and rules globally.

You can also register it per-workspace via `.agents/plugins.json` or `.agents/plugins/agy-autoresearch`.

### 2. Verify Setup

```bash
node bin/agy-autoresearch.ts doctor
```

### 3. Start an Autonomous Loop in Antigravity

In any project workspace, ask Antigravity (optionally prefixed with `/goal` for overnight runs):

```text
/goal Run autoresearch to optimize unit test runtime while keeping all tests passing
```

Antigravity will:
1. Load the `autoresearch` / `autoresearch-create` skill.
2. Call `init_experiment` to initialize `.auto/log.jsonl` and `.auto/state.json`.
3. Create `.auto/prompt.md`, `.auto/measure.sh`, and optional `.auto/checks.sh`.
4. Run the baseline via `run_experiment`, then loop continuously: edit → measure → keep/revert → log → repeat.

---

## Session Layout (`.auto/`)

100% compatible with `pi-autoresearch` `.auto/` layout (plus `.auto/state.json` and `.auto/dashboard.md`; legacy flat `autoresearch.*` files are also read):

| File | Purpose |
|---|---|
| `.auto/prompt.md` | Living session playbook (objective, metrics, files in scope, what's been tried) |
| `.auto/measure.sh` | Benchmark script emitting `METRIC <name>=<number>` and optional `TIMING start/end <phase>` |
| `.auto/log.jsonl` | Append-only experiment log (config headers, run records, hook telemetry) |
| `.auto/state.json` | Loop lifecycle FSM (`inactive` / `idle` / `running` / `paused` / `finalized`) |
| `.auto/dashboard.md` | Auto-updated Markdown dashboard with Mermaid chart and full run table |
| `.auto/checks.sh` | Optional backpressure correctness checks (tests, types, lint) |
| `.auto/ideas.md` | Optional ideas backlog |
| `.auto/config.json` | Optional config (`workingDir`, `maxIterations`, `maxConsecutiveFailures`, `maxAutoResumeTurns`) |
| `.auto/hooks/{before,after}.sh` | Optional executable iteration hooks |

---

## Standalone CLI

```bash
node bin/agy-autoresearch.ts status [--cwd <dir>]
node bin/agy-autoresearch.ts summary [--cwd <dir>]
node bin/agy-autoresearch.ts pause [reason]
node bin/agy-autoresearch.ts resume
node bin/agy-autoresearch.ts finalize
node bin/agy-autoresearch.ts clear
node bin/agy-autoresearch.ts export [--port 4173]
node bin/agy-autoresearch.ts doctor
```

---

## Development & Testing

```bash
mise run check
# or
npm test
```

## License

MIT. Inspired by [pi-autoresearch](https://github.com/davebcn87/pi-autoresearch) (MIT) and [karpathy/autoresearch](https://github.com/karpathy/autoresearch).
