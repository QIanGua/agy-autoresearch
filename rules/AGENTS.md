# agy-autoresearch Plugin Rules

When working in a repository with an active `.auto/` autoresearch session or when the user invokes autoresearch:

1. **Always pass `cwd`** (the absolute workspace root path) to `init_experiment`, `run_experiment`, `autoresearch_status`, `autoresearch_control`, `autoresearch_export`, and `autoresearch_summary`.
2. **Use `run_experiment` for every benchmark attempt** instead of running `.auto/measure.sh` via `run_command`. `run_experiment` owns timing, checks, keep/discard decisions, VCS commit/revert, `.auto/log.jsonl`, and `.auto/dashboard.md`.
3. **Never hand-edit `.auto/log.jsonl` or `.auto/state.json`**. Use `init_experiment`, `run_experiment`, and `autoresearch_control`.
4. **Respect pauses and finalization**: if `.auto/state.json` is `paused` or `finalized`, do not resume the loop unless the user explicitly asks to resume.
