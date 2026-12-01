import * as fs from "node:fs";
import * as path from "node:path";
import { firstComparableBaseline, firstSuccessfulRun, loadJsonlState } from "./jsonl.ts";
import {
  computeConfidence,
  currentSegmentRuns,
  findBestRun,
  formatDelta,
  formatNum,
} from "./metrics.ts";
import { ensureParentDir, sessionFilePath } from "./paths.ts";
import { readLoopState } from "./state.ts";
import { timingSummary } from "./timing.ts";
import type { ExperimentRun, ExperimentStatus, ReconstructedState } from "./types.ts";

const RECENT_RUN_LIMIT = 50;
const STATUS_WIDTH = "checks_failed".length;

function readTrimmed(filePath: string): string {
  if (!fs.existsSync(filePath)) return "";
  try {
    return fs.readFileSync(filePath, "utf8").trim();
  } catch {
    return "";
  }
}

function readablePath(workDir: string, filePath: string): string {
  const rel = path.relative(workDir, filePath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return filePath;
  return rel;
}

function countByStatus(runs: readonly ExperimentRun[]): Record<ExperimentStatus, number> {
  const counts: Record<ExperimentStatus, number> = {
    keep: 0,
    discard: 0,
    crash: 0,
    checks_failed: 0,
  };
  for (const r of runs) counts[r.status]++;
  return counts;
}

function formatRunLine(run: ExperimentRun, baseline: number | null): string {
  const head = `#${run.run} ${run.status.padEnd(STATUS_WIDTH)} ${formatNum(run.metric)}${formatDelta(run.metric, baseline)}`;
  const parts = [head];
  if (run.description) parts.push(`desc: ${run.description}`);
  if (run.timing) parts.push(timingSummary(run.timing));
  if (run.asi) {
    for (const [key, label] of [
      ["hypothesis", "hyp"],
      ["learning", "learned"],
      ["next_action_hint", "next"],
      ["rollback_reason", "rollback"],
    ] as const) {
      const val = run.asi[key];
      if (typeof val === "string" && val.trim()) {
        parts.push(`${label}: ${val.trim()}`);
      }
    }
  }
  return parts.join(" | ");
}

/**
 * Deterministic lossless summary for context recovery (SessionStart, /compact, fresh agents).
 */
export function buildCompactionSummary(workDir: string): string {
  const jsonlPath = sessionFilePath(workDir, "log");
  const promptPath = sessionFilePath(workDir, "prompt");
  const ideasPath = sessionFilePath(workDir, "ideas");
  const state = loadJsonlState(jsonlPath);
  const loopState = readLoopState(workDir);
  const segRuns = currentSegmentRuns(state.results, state.currentSegment);
  const counts = countByStatus(segRuns);
  const baseline = firstSuccessfulRun(state.results, state.currentSegment);
  const best = findBestRun(state.results, state.currentSegment, state.bestDirection);
  const confidence = computeConfidence(state.results, state.currentSegment, state.bestDirection);

  const sections: string[] = [];

  sections.push(
    [
      "# Autoresearch Session State",
      "",
      "Persisted `.auto/` files are the source of truth. Resume or continue using the autoresearch MCP tools.",
    ].join("\n"),
  );

  const sessionLines = [
    "## Session",
    "",
    `Goal: ${state.name ?? "—"}`,
    `Phase: ${loopState.phase}${loopState.pausedReason ? ` (${loopState.pausedReason})` : ""}`,
    `Metric: ${state.metricName} (${state.metricUnit || "unitless"}, ${state.bestDirection} is better)`,
    segRuns.length === 0
      ? "Runs so far: 0"
      : `Runs so far: ${segRuns.length} (${counts.keep} keep · ${counts.discard} discard · ${counts.crash} crash · ${counts.checks_failed} checks_failed)`,
  ];

  if (baseline) {
    sessionLines.push(`Baseline (#${baseline.run}): ${formatNum(baseline.metric, state.metricUnit)}`);
  }
  if (best && baseline && best.run !== baseline.run) {
    let bestLine = `Best (#${best.run}): ${formatNum(best.metric, state.metricUnit)}${formatDelta(best.metric, baseline.metric)}`;
    const firstBase = firstComparableBaseline(
      state.results,
      state.metricName,
      state.metricUnit,
      state.bestDirection,
    );
    if (firstBase && firstBase.segment !== state.currentSegment && firstBase.metric !== 0) {
      const pct = ((best.metric - firstBase.metric) / Math.abs(firstBase.metric)) * 100;
      bestLine += ` (${pct >= 0 ? "+" : ""}${pct.toFixed(1)}% from first baseline)`;
    }
    sessionLines.push(bestLine);
  }
  if (confidence !== null) {
    sessionLines.push(`Marginal confidence: ${confidence.toFixed(1)}× noise floor`);
  }
  sections.push(sessionLines.join("\n"));

  const kept = segRuns.filter((r) => r.status === "keep" && Number.isFinite(r.metric));
  if (kept.length > 1 && baseline) {
    const milestoneLines = kept.slice(-15).map((r) => {
      const finding =
        typeof r.asi?.finding === "string" && r.asi.finding.trim()
          ? ` — ${r.asi.finding.trim().slice(0, 180)}`
          : "";
      return `- #${r.run} ${formatNum(r.metric, state.metricUnit)}${formatDelta(r.metric, baseline.metric)}: ${r.description || "(no description)"}${finding}`;
    });
    sections.push(`## Kept Milestones\n\n${milestoneLines.join("\n")}`);
  }

  const promptContent = readTrimmed(promptPath);
  if (promptContent) {
    sections.push(`## Experiment Rules (${readablePath(workDir, promptPath)})\n\n${promptContent}`);
  }

  const ideasContent = readTrimmed(ideasPath);
  if (ideasContent) {
    sections.push(`## Ideas Backlog (${readablePath(workDir, ideasPath)})\n\n${ideasContent}`);
  }

  const recent = state.results.slice(-RECENT_RUN_LIMIT);
  if (recent.length === 0) {
    sections.push("## Recent Runs\n\nNo runs yet — establish the baseline with `run_experiment`.");
  } else {
    const lines = recent.map((run) => {
      const base =
        run.status === "crash" || run.status === "checks_failed"
          ? null
          : (firstSuccessfulRun(state.results, run.segment)?.metric ?? null);
      return formatRunLine(run, base);
    });
    sections.push(
      [
        `## Recent Runs (last ${recent.length})`,
        "",
        ...lines,
        "",
        `Full log: ${readablePath(workDir, jsonlPath)}`,
      ].join("\n"),
    );
  }

  return sections.join("\n\n");
}

/**
 * Compact inline Markdown card for Antigravity UI (`metadata.user_markdown`).
 */
export function buildInlineStatusCard(workDir: string): string {
  const state = loadJsonlState(sessionFilePath(workDir, "log"));
  const loopState = readLoopState(workDir);
  const segRuns = currentSegmentRuns(state.results, state.currentSegment);
  const counts = countByStatus(segRuns);
  const baseline = firstSuccessfulRun(state.results, state.currentSegment);
  const best = findBestRun(state.results, state.currentSegment, state.bestDirection);
  const confidence = computeConfidence(state.results, state.currentSegment, state.bestDirection);

  const badge =
    loopState.phase === "running"
      ? "🟢 Running"
      : loopState.phase === "paused"
        ? "🟡 Paused"
        : loopState.phase === "finalized"
          ? "🏁 Finalized"
          : "⚪ Idle";

  const title = state.name ?? "Autoresearch";
  const parts = [`**${title}** · ${badge} · **${segRuns.length}** runs (${counts.keep} keep, ${counts.discard} discard${counts.crash ? `, ${counts.crash} crash` : ""}${counts.checks_failed ? `, ${counts.checks_failed} checks_failed` : ""})`];

  if (baseline) {
    let metricLine = `Metric \`${state.metricName}\`: baseline **${formatNum(baseline.metric, state.metricUnit)}**`;
    if (best && best.run !== baseline.run) {
      metricLine += ` → best **${formatNum(best.metric, state.metricUnit)}**${formatDelta(best.metric, baseline.metric)}`;
    }
    if (confidence !== null) {
      const icon = confidence >= 2.0 ? "🟢" : confidence >= 1.0 ? "🟡" : "🔴";
      metricLine += ` · confidence ${icon} **${confidence.toFixed(1)}×**`;
    }
    parts.push(metricLine);
  }

  const latest = segRuns[segRuns.length - 1];
  if (latest) {
    const timing = latest.timing ? ` · ${timingSummary(latest.timing)}` : "";
    parts.push(`Latest #${latest.run} (\`${latest.status}\`): ${latest.description}${timing}`);
  }

  return parts.join("\n\n");
}

/**
 * Rich Markdown dashboard report (`.auto/dashboard.md`) with Mermaid progression chart.
 */
export function buildMarkdownDashboard(workDir: string): string {
  const state: ReconstructedState = loadJsonlState(sessionFilePath(workDir, "log"));
  const loopState = readLoopState(workDir);
  const segRuns = currentSegmentRuns(state.results, state.currentSegment);
  const baseline = firstSuccessfulRun(state.results, state.currentSegment);
  const best = findBestRun(state.results, state.currentSegment, state.bestDirection);
  const confidence = computeConfidence(state.results, state.currentSegment, state.bestDirection);
  const counts = countByStatus(segRuns);

  const lines: string[] = [
    `# Autoresearch Dashboard: ${state.name ?? "Session"}`,
    "",
    `- **Status**: \`${loopState.phase}\`${loopState.pausedReason ? ` (${loopState.pausedReason})` : ""}`,
    `- **Primary metric**: \`${state.metricName}\` (${state.metricUnit || "unitless"}, ${state.bestDirection} is better)`,
    `- **Runs**: ${segRuns.length} (${counts.keep} keep, ${counts.discard} discard, ${counts.crash} crash, ${counts.checks_failed} checks_failed)`,
    `- **Baseline**: ${baseline ? `#${baseline.run} — ${formatNum(baseline.metric, state.metricUnit)}` : "—"}`,
    `- **Best**: ${best ? `#${best.run} — ${formatNum(best.metric, state.metricUnit)}${baseline ? formatDelta(best.metric, baseline.metric) : ""}` : "—"}`,
    `- **Marginal confidence**: ${confidence !== null ? `${confidence.toFixed(1)}× noise floor` : "— (needs 3+ valid runs)"}`,
    "",
  ];

  // Mermaid xychart-beta for valid numeric runs
  const validRuns = segRuns.filter(
    (r) => (r.status === "keep" || r.status === "discard") && Number.isFinite(r.metric),
  );
  if (validRuns.length >= 2) {
    const xLabels = validRuns.map((r) => `"#${r.run}"`).join(", ");
    const yValues = validRuns.map((r) => Number(r.metric.toFixed(4))).join(", ");
    const minVal = Math.min(...validRuns.map((r) => r.metric));
    const maxVal = Math.max(...validRuns.map((r) => r.metric));
    const pad = Math.max((maxVal - minVal) * 0.1, Math.abs(maxVal) * 0.05, 1);
    const yMin = Number((minVal >= 0 ? Math.max(0, minVal - pad) : minVal - pad).toFixed(2));
    const yMax = Number((maxVal + pad).toFixed(2));

    lines.push(
      "## Metric Progression",
      "",
      "```mermaid",
      "xychart-beta",
      `    title "${(state.name ?? "Autoresearch").replace(/"/g, "'")} (${state.metricName})"`,
      `    x-axis [${xLabels}]`,
      `    y-axis "${state.metricName}${state.metricUnit ? ` (${state.metricUnit})` : ""}" ${yMin} --> ${yMax}`,
      `    line [${yValues}]`,
      "```",
      "",
    );
  }

  lines.push("## Experiments", "");
  if (segRuns.length === 0) {
    lines.push("_No experiments logged yet._");
  } else {
    lines.push("| Run | Commit | Status | Metric | Delta | Timing | Description |");
    lines.push("| ---: | :--- | :--- | ---: | ---: | :--- | :--- |");
    for (const r of segRuns) {
      const delta =
        baseline && (r.status === "keep" || r.status === "discard")
          ? formatDelta(r.metric, baseline.metric).trim() || "baseline"
          : "—";
      const timing = r.timing ? timingSummary(r.timing) : "—";
      const desc = r.description.replace(/\|/g, "\\|");
      lines.push(
        `| #${r.run} | \`${r.commit || "—"}\` | \`${r.status}\` | ${formatNum(r.metric, state.metricUnit)} | ${delta} | ${timing} | ${desc} |`,
      );
    }
  }

  return lines.join("\n") + "\n";
}

export function writeMarkdownDashboard(workDir: string): string {
  const outPath = sessionFilePath(workDir, "dashboard");
  ensureParentDir(outPath);
  const content = buildMarkdownDashboard(workDir);
  fs.writeFileSync(outPath, content, "utf8");
  return outPath;
}
