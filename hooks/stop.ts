#!/usr/bin/env node
import { loadJsonlState } from "../src/core/jsonl.ts";
import {
  countConsecutiveFailures,
  currentSegmentRuns,
  findBestMetric,
  formatNum,
} from "../src/core/metrics.ts";
import {
  hasSessionFiles,
  readConfig,
  resolveWorkDir,
  sessionFilePath,
  validateWorkDir,
} from "../src/core/paths.ts";
import {
  evaluateStopDecision,
  readLoopState,
  transitionLoopState,
  writeLoopState,
} from "../src/core/state.ts";

interface StopHookInput {
  cwd?: string;
  workspacePaths?: string[];
  terminationReason?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
}

async function readStdinJson<T>(): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return {} as T;
  }
}

async function main(): Promise<void> {
  const input = await readStdinJson<StopHookInput>();
  const sessionCwd =
    (typeof input.cwd === "string" && input.cwd) ||
    (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) ||
    "";

  if (!sessionCwd || validateWorkDir(sessionCwd) !== null) {
    process.stdout.write("{}\n");
    return;
  }

  const workDir = resolveWorkDir(sessionCwd);
  if (!hasSessionFiles(workDir)) {
    process.stdout.write("{}\n");
    return;
  }

  const cfg = readConfig(sessionCwd);
  const loopState = readLoopState(workDir);
  const jsonlState = loadJsonlState(sessionFilePath(workDir, "log"));
  const segRuns = currentSegmentRuns(jsonlState.results, jsonlState.currentSegment);
  const maxIterationsReached =
    cfg.maxIterations !== undefined && segRuns.length >= cfg.maxIterations;
  const consecutiveFailures = countConsecutiveFailures(jsonlState.results, jsonlState.currentSegment);

  const decision = evaluateStopDecision({
    state: loopState,
    terminationReason: typeof input.terminationReason === "string" ? input.terminationReason : "NO_TOOL_CALL",
    fullyIdle: input.fullyIdle !== false,
    continuationActive: input.continuationActive === true,
    maxIterationsReached,
    consecutiveFailures,
    maxConsecutiveFailures: cfg.maxConsecutiveFailures ?? null,
    maxAutoResumeTurns: cfg.maxAutoResumeTurns ?? null,
  });

  if (decision.pauseOnStop) {
    writeLoopState(workDir, transitionLoopState(loopState, { type: "pause", reason: decision.pauseOnStop }));
    process.stdout.write("{}\n");
    return;
  }

  if (!decision.shouldContinue) {
    process.stdout.write("{}\n");
    return;
  }

  const nextState = transitionLoopState(loopState, { type: "stop_continued" });
  writeLoopState(workDir, nextState);

  const best = findBestMetric(jsonlState.results, jsonlState.currentSegment, jsonlState.bestDirection);
  const bestText =
    best !== null ? ` (best ${jsonlState.metricName}: ${formatNum(best, jsonlState.metricUnit)})` : "";

  const output = {
    decision: "continue",
    reason:
      `Autoresearch loop is active (turn #${nextState.autoResumeTurns}, ${segRuns.length} runs${bestText}). ` +
      `Pick the next hypothesis from .auto/prompt.md or .auto/ideas.md, make the change, and call run_experiment. ` +
      `Only stop if the user asks to pause/finalize or calls autoresearch_control.`,
  };

  process.stdout.write(JSON.stringify(output) + "\n");
}

void main().catch(() => {
  process.stdout.write("{}\n");
});
