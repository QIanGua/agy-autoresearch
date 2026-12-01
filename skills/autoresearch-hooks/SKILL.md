---
name: autoresearch-hooks
description: >-
  Author pre/post-iteration hooks (.auto/hooks/before.sh and .auto/hooks/after.sh) for an autoresearch session.
  Use when asked to add research fetching, notifications, learnings journals, auto-tagging, anti-thrash checks, or idea rotation.
---

# Autoresearch Iteration Hooks

Optional executable scripts run automatically by `run_experiment` / `init_experiment` at iteration boundaries:

```text
.auto/hooks/
  before.sh    # fires on init and after each logged run (prospective steering)
  after.sh     # fires after each logged run_experiment (retrospective side effects)
```

Both files are optional and preserved across reverts because they live under `.auto/`. Non-executable files are silently skipped.

## Contract

- **Stdin**: single-line JSON payload (parse with `jq`):
  - `before.sh`: `{ event: "before", cwd, next_run, last_run, session: { metric_name, metric_unit, direction, baseline_metric, best_metric, run_count, goal } }`
  - `after.sh`: `{ event: "after", cwd, run_entry, session: { ... } }`
- **Stdout** (capped at 8 KB): returned to the agent inside the tool output as a `[before hook]` / `[after hook]` steer block. Empty stdout = silent.
- **Non-zero exit or >30s timeout**: surfaced as an error note; logged to `.auto/log.jsonl` as `{"type":"hook",...}`.

## Reference Examples

Browse `examples/` next to this `SKILL.md`:
- `examples/before/`: `external-search.sh`, `qmd-search.sh`, `anti-thrash.sh`, `idea-rotator.sh`, `hypothesis-reflection.sh`, `context-rotation.sh`
- `examples/after/`: `learnings-journal.sh`, `macos-notify.sh`, `auto-tag-winners.sh`

## Steps

1. Read `.auto/prompt.md` to understand the session objective and metric.
2. Copy the closest example to `.auto/hooks/before.sh` or `.auto/hooks/after.sh`, adapt it, and `chmod +x`.
3. Sanity-test with piped mock JSON before relying on it in the loop.
