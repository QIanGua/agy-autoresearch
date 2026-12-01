---
name: autoresearch-finalize
description: >-
  Finalize an autoresearch session into clean, independent, reviewable branches from merge-base.
  Use when asked to "finalize autoresearch", "clean up experiments", or "prepare autoresearch for review".
---

# Finalize Autoresearch

Turn a noisy autoresearch branch into clean, independent branches — one per logical change, each starting from the merge-base, with zero `.auto/` session artifacts included.

## Step 0 — Stop the Loop

Call `autoresearch_control(cwd=..., action="finalize")` so the `Stop` hook will not auto-continue while you split commits.

## Step 1 — Analyze and Propose Groups

1. Read `.auto/log.jsonl` (legacy: `autoresearch.jsonl`) and filter to **kept** experiments only.
2. Read `.auto/prompt.md` for context.
3. Expand short commit hashes to full hashes:
   - In Git repos: `git rev-parse <short_hash>` and `git merge-base HEAD main`
   - In Jujutsu colocated repos: `jj --no-pager log -r <short_hash> --no-graph -T 'commit_id'` and `jj --no-pager log -r 'fork_point(@ | main)' --no-graph -T 'commit_id'`
4. Inspect diff stats between kept commits (`$BASE..<commit>`, then `<prev_kept>..<commit>`).
5. Group kept commits into logical changesets:
   - Preserve application order.
   - **No two groups may touch the same file** (merge overlapping groups so every branch merges cleanly in any order).
   - Flag any cross-file API dependencies.
   - Keep groups focused and small.

Present the proposed grouping to the user and **wait for approval** before creating branches.

## Step 2 — Write `groups.json` and Run `finalize.sh`

Write `/tmp/groups.json`:

```json
{
  "base": "<full merge-base hash>",
  "trunk": "main",
  "final_tree": "<full hash of final kept commit>",
  "goal": "short-slug",
  "groups": [
    {
      "title": "Switch to forks pool",
      "body": "Why + what changed.\n\nExperiments: #3, #5\nMetric: total_time 42.3s → 38.1s (-9.9%)",
      "last_commit": "<full hash of last kept commit in this group>",
      "slug": "forks-pool"
    }
  ]
}
```

Run the bundled script (resolve `<SKILL_DIR>` to this skill's directory):

```bash
bash <SKILL_DIR>/finalize.sh /tmp/groups.json
```

> **Jujutsu (`jj`) note**: `finalize.sh` supports both named Git branches and detached HEAD (such as `jj` colocated repos), restoring your original HEAD after creating independent `autoresearch/<goal>/NN-<slug>` branches. You can then inspect or push them via `jj git push` or `jj bookmark list`.

The script creates one independent branch per group from `base`, verifies the union matches `final_tree` (excluding `.auto/`), verifies no session artifacts leaked, and prints cleanup commands plus any remaining `.auto/ideas.md` backlog.

## Step 3 — Report

Report the created branches, overall metric improvement (baseline → best), and cleanup commands.
