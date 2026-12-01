import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  appendHookLogEntryIfConfigured,
  runSessionHook,
  steerMessageFor,
} from "./hooks-runner.ts";
import {
  appendPrevLearningToLog,
  firstComparableBaseline,
  loadJsonlState,
  readLastRunEntry,
} from "./jsonl.ts";
import {
  computeConfidence,
  currentSegmentRuns,
  findBaselineMetric,
  findBaselineSecondary,
  findBestMetric,
  formatNum,
  isBetter,
  parseMetricLines,
} from "./metrics.ts";
import {
  ensureParentDir,
  readConfig,
  resolveWorkDir,
  sessionFileCandidates,
  sessionFilePath,
  validateWorkDir,
} from "./paths.ts";
import {
  readLoopState,
  transitionLoopState,
  writeLoopState,
} from "./state.ts";
import { buildInlineStatusCard, writeMarkdownDashboard } from "./summary.ts";
import { formatDuration, summarizeTiming, TimingCollector, timingSummary } from "./timing.ts";
import type {
  ExperimentRun,
  ExperimentStatus,
  ExperimentTiming,
  MetricDirection,
  ReconstructedState,
  SessionSnapshot,
} from "./types.ts";
import {
  commitKeepChanges,
  commitSessionFiles,
  detectVcs,
  getShortCommit,
  revertCodeChanges,
} from "./vcs.ts";

const EXPERIMENT_MAX_LINES = 20;
const EXPERIMENT_MAX_BYTES = 4 * 1024;
const MAX_BUFFER_BYTES = 64 * 1024;

export interface InitExperimentInput {
  cwd: string;
  name: string;
  metric_name: string;
  metric_unit?: string;
  direction?: MetricDirection;
}

export interface RunExperimentInput {
  cwd: string;
  description?: string;
  command?: string;
  hypothesis?: string;
  prev_learning?: string;
  keep_on_tie?: boolean;
  revisits_run?: number;
  asi?: Record<string, unknown>;
  timeout_seconds?: number;
  checks_timeout_seconds?: number;
}

export interface ToolTextResult {
  ok: boolean;
  text: string;
  data?: Record<string, unknown>;
}

function killTree(pid: number): void {
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already exited
    }
  }
}

export function isMeasureScriptCommand(command: string): boolean {
  let cmd = command.trim();
  cmd = cmd.replace(/^(?:\w+=\S*\s+)+/, "");
  let prev: string;
  do {
    prev = cmd;
    cmd = cmd.replace(/^(?:env|time|nice|nohup)(?:\s+-\S+(?:\s+\d+)?)*\s+/, "");
  } while (cmd !== prev);
  return /^(?:(?:bash|sh|source)\s+(?:-\w+\s+)*)?(?:\/|\.{1,2}\/|[\w.-]+\/)*(?:autoresearch\.sh|\.auto\/measure\.sh)(?:\s|$)/.test(
    cmd,
  );
}

function truncateTail(
  text: string,
  maxLines = EXPERIMENT_MAX_LINES,
  maxBytes = EXPERIMENT_MAX_BYTES,
): { content: string; truncated: boolean } {
  const lines = text.split("\n");
  let truncated = false;
  let slice = lines;
  if (slice.length > maxLines) {
    slice = slice.slice(-maxLines);
    truncated = true;
  }
  let joined = slice.join("\n");
  if (Buffer.byteLength(joined, "utf8") > maxBytes) {
    truncated = true;
    const buf = Buffer.from(joined, "utf8");
    const tail = buf.subarray(buf.length - maxBytes);
    const nl = tail.indexOf(0x0a);
    joined = (nl >= 0 ? tail.subarray(nl + 1) : tail).toString("utf8");
  }
  return { content: joined, truncated };
}

function buildSessionSnapshot(state: ReconstructedState): SessionSnapshot {
  const seg = state.currentSegment;
  return {
    metric_name: state.metricName,
    metric_unit: state.metricUnit,
    direction: state.bestDirection,
    baseline_metric: findBaselineMetric(state.results, seg),
    best_metric: findBestMetric(state.results, seg, state.bestDirection),
    run_count: currentSegmentRuns(state.results, seg).length,
    goal: state.name ?? "Autoresearch",
  };
}

interface SpawnedOutput {
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  fullOutputPath?: string;
}

function runShellWithTiming(
  command: string,
  cwd: string,
  timeoutMs: number,
  collector: TimingCollector,
): Promise<SpawnedOutput> {
  return new Promise<SpawnedOutput>((resolve, reject) => {
    let timedOut = false;
    const child = spawn("bash", ["-c", command], {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const chunks: Buffer[] = [];
    let chunksBytes = 0;
    let totalBytes = 0;
    let fullOutputPath: string | undefined;
    let fullStream: fs.WriteStream | undefined;

    const handleChunk = (data: Buffer) => {
      totalBytes += data.length;
      if (totalBytes > EXPERIMENT_MAX_BYTES && !fullOutputPath) {
        fullOutputPath = path.join(tmpdir(), `agy-experiment-${randomBytes(6).toString("hex")}.log`);
        fullStream = fs.createWriteStream(fullOutputPath);
        for (const c of chunks) fullStream.write(c);
      }
      if (fullStream) fullStream.write(data);

      chunks.push(data);
      chunksBytes += data.length;
      while (chunksBytes > MAX_BUFFER_BYTES && chunks.length > 1) {
        const removed = chunks.shift()!;
        chunksBytes -= removed.length;
      }
    };

    child.stdout?.on("data", (d: Buffer) => {
      collector.feed(d, "stdout");
      handleChunk(d);
    });
    child.stderr?.on("data", (d: Buffer) => {
      collector.feed(d, "stderr");
      handleChunk(d);
    });

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            if (child.pid) killTree(child.pid);
          }, timeoutMs)
        : undefined;

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      fullStream?.end();
      reject(err);
    });

    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      fullStream?.end();
      resolve({
        exitCode: code,
        timedOut,
        output: Buffer.concat(chunks).toString("utf8"),
        fullOutputPath,
      });
    });
  });
}

function runChecksScript(
  checksPath: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ pass: boolean; timedOut: boolean; output: string; durationSeconds: number }> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    let timedOut = false;
    const child = spawn("bash", [checksPath], {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    child.stdout?.on("data", (d: Buffer) => chunks.push(d));
    child.stderr?.on("data", (d: Buffer) => chunks.push(d));

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            if (child.pid) killTree(child.pid);
          }, timeoutMs)
        : undefined;

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      resolve({
        pass: false,
        timedOut: false,
        output: err.message,
        durationSeconds: (Date.now() - t0) / 1000,
      });
    });

    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({
        pass: code === 0 && !timedOut,
        timedOut,
        output: Buffer.concat(chunks).toString("utf8").trim(),
        durationSeconds: (Date.now() - t0) / 1000,
      });
    });
  });
}

export async function initExperiment(input: InitExperimentInput): Promise<ToolTextResult> {
  if (!input.name.trim() || !input.metric_name.trim()) {
    return { ok: false, text: "❌ Both `name` and `metric_name` must be non-empty strings." };
  }
  const workDirError = validateWorkDir(input.cwd);
  if (workDirError) {
    return { ok: false, text: `❌ ${workDirError}` };
  }
  const workDir = resolveWorkDir(input.cwd);
  const cfg = readConfig(input.cwd);
  const jsonlPath = sessionFilePath(workDir, "log");
  const prevState = loadJsonlState(jsonlPath);
  const isReinit = prevState.results.length > 0;
  const direction: MetricDirection = input.direction === "higher" ? "higher" : "lower";
  const unit = input.metric_unit ?? "";

  ensureParentDir(jsonlPath);
  const header = JSON.stringify({
    type: "config",
    name: input.name,
    metricName: input.metric_name,
    metricUnit: unit,
    bestDirection: direction,
  });
  fs.appendFileSync(jsonlPath, header + "\n", "utf8");

  const prevLoop = readLoopState(workDir);
  const wasInactive = prevLoop.phase !== "running";
  const nextLoop = transitionLoopState(prevLoop, { type: "activate", resetTurns: true });
  writeLoopState(workDir, nextLoop);
  writeMarkdownDashboard(workDir);

  let hookSteer = "";
  if (wasInactive) {
    const newState = loadJsonlState(jsonlPath);
    const hookRes = await runSessionHook({
      event: "before",
      cwd: workDir,
      next_run: newState.results.length + 1,
      last_run: readLastRunEntry(jsonlPath),
      session: buildSessionSnapshot(newState),
    });
    appendHookLogEntryIfConfigured(jsonlPath, "before", hookRes);
    const steer = steerMessageFor("before", hookRes);
    if (steer) hookSteer = `\n\n[before hook]\n${steer}`;
  }

  const reinitNote = isReinit
    ? " (re-initialized — previous results archived, new baseline needed)"
    : "";
  const limitNote =
    cfg.maxIterations !== undefined
      ? `\nMax iterations: ${cfg.maxIterations} (from .auto/config.json)`
      : "";
  const workDirNote = workDir !== path.resolve(input.cwd) ? `\nWorking directory: ${workDir}` : "";
  const vcs = detectVcs(workDir);

  return {
    ok: true,
    text:
      `✅ Experiment initialized: "${input.name}"${reinitNote}\n` +
      `Metric: ${input.metric_name} (${unit || "unitless"}, ${direction} is better)\n` +
      `VCS: ${vcs}${limitNote}${workDirNote}\n` +
      `Config written to .auto/log.jsonl. Now establish the baseline with run_experiment.${hookSteer}`,
    data: {
      name: input.name,
      metricName: input.metric_name,
      metricUnit: unit,
      direction,
      vcs,
      workDir,
      isReinit,
    },
  };
}

export async function runExperiment(input: RunExperimentInput): Promise<ToolTextResult> {
  const workDirError = validateWorkDir(input.cwd);
  if (workDirError) {
    return { ok: false, text: `❌ ${workDirError}` };
  }
  const workDir = resolveWorkDir(input.cwd);
  const cfg = readConfig(input.cwd);
  const jsonlPath = sessionFilePath(workDir, "log");
  const state = loadJsonlState(jsonlPath);

  if (state.name === null) {
    return {
      ok: false,
      text: "❌ No experiment session initialized. Call `init_experiment` first before running experiments.",
    };
  }

  const segRunsBefore = currentSegmentRuns(state.results, state.currentSegment);
  if (cfg.maxIterations !== undefined && segRunsBefore.length >= cfg.maxIterations) {
    return {
      ok: false,
      text: `🛑 Maximum experiments reached (${cfg.maxIterations}). Call init_experiment to start a new segment or update .auto/config.json.`,
    };
  }

  const measurePath = sessionFilePath(workDir, "measure");
  const hasMeasureScript = fs.existsSync(measurePath);
  const benchmarkRel = path.relative(workDir, measurePath) || path.basename(measurePath);
  const command =
    typeof input.command === "string" && input.command.trim()
      ? input.command.trim()
      : hasMeasureScript
        ? `./${benchmarkRel}`
        : "";

  if (!command) {
    return {
      ok: false,
      text: `❌ No command provided and no ${benchmarkRel} found. Pass command or create .auto/measure.sh.`,
    };
  }

  if (hasMeasureScript && !isMeasureScriptCommand(command)) {
    return {
      ok: false,
      text:
        `❌ ${benchmarkRel} exists — you must run it instead of a custom command.\n` +
        `Found: ${measurePath}\nYour command: ${command}\n` +
        `Omit command (defaults to ./${benchmarkRel}) or pass command: "./${benchmarkRel}".`,
    };
  }

  const description =
    typeof input.description === "string" && input.description.trim()
      ? input.description.trim()
      : command;

  // Attach prev_learning to immediately preceding run
  const hadPriorRun = state.results.length > 0;
  const prevLearning = typeof input.prev_learning === "string" ? input.prev_learning.trim() : "";
  if (prevLearning && hadPriorRun) {
    const lastRun = state.results[state.results.length - 1]!;
    appendPrevLearningToLog(jsonlPath, lastRun.run, prevLearning);
  }

  const loopStateBefore = readLoopState(workDir);
  const iterationStart = loopStateBefore.iterationStartedAt ?? Date.now();
  const timeoutSec =
    typeof input.timeout_seconds === "number" && Number.isFinite(input.timeout_seconds) && input.timeout_seconds > 0
      ? input.timeout_seconds
      : 600;
  const timeoutMs = timeoutSec * 1000;
  const t0 = Date.now();
  const collector = new TimingCollector(t0);
  const spawned = await runShellWithTiming(command, workDir, timeoutMs, collector);
  const runEndedAt = Date.now();
  const durationSeconds = (runEndedAt - t0) / 1000;
  const spans = collector.finish(runEndedAt);
  spans.push({ name: "run_experiment", startedAt: t0, endedAt: runEndedAt, source: "automatic" });

  const benchmarkPassed = spawned.exitCode === 0 && !spawned.timedOut;

  // Optional backpressure checks
  let checksPass: boolean | null = null;
  let checksTimedOut = false;
  let checksOutput = "";
  let checksDuration = 0;

  const checksPath = sessionFilePath(workDir, "checks");
  if (benchmarkPassed && fs.existsSync(checksPath)) {
    const ct0 = Date.now();
    const checksRes = await runChecksScript(
      checksPath,
      workDir,
      (input.checks_timeout_seconds ?? 300) * 1000,
    );
    checksPass = checksRes.pass;
    checksTimedOut = checksRes.timedOut;
    checksOutput = checksRes.output;
    checksDuration = checksRes.durationSeconds;
    spans.push({ name: "checks", startedAt: ct0, endedAt: Date.now(), source: "automatic" });
  }

  const parsedMap = parseMetricLines(spawned.output);
  const parsedPrimary = parsedMap.get(state.metricName) ?? null;
  const parsedSecondary: Record<string, number> = {};
  for (const [k, v] of parsedMap.entries()) {
    if (k !== state.metricName) parsedSecondary[k] = v;
  }

  const llmTrunc = truncateTail(spawned.output);

  // Format error gate: passing benchmark without primary METRIC does not log or touch VCS
  if (benchmarkPassed && checksPass !== false && parsedPrimary === null) {
    const foundKeys = [...parsedMap.keys()];
    const partialTiming = summarizeTiming(spans);
    let errText =
      `❌ Incompatible benchmark output — command exited 0 in ${formatDuration(durationSeconds)} ` +
      `but did not emit "METRIC ${state.metricName}=<number>".\n`;
    if (foundKeys.length > 0) {
      errText += `Found METRIC keys: ${foundKeys.join(", ")} (expected "${state.metricName}").\n`;
    }
    errText += `Not logged yet; working tree was NOT committed or reverted. Fix the benchmark output format and re-run run_experiment.\n`;
    errText += `⏱ ${timingSummary(partialTiming)}\n\n${llmTrunc.content}`;
    if (llmTrunc.truncated && spawned.fullOutputPath) {
      errText += `\n\n[Truncated. Full output: ${spawned.fullOutputPath}]`;
    }
    return {
      ok: false,
      text: errText,
      data: { incompatibleOutput: true, foundKeys },
    };
  }

  // Decide keep / discard / crash / checks_failed
  const prevBest = findBestMetric(state.results, state.currentSegment, state.bestDirection);
  let status: ExperimentStatus;
  let metric: number;

  if (!benchmarkPassed) {
    status = "crash";
    metric = 0;
  } else if (checksPass === false) {
    status = "checks_failed";
    metric = parsedPrimary ?? 0;
  } else {
    metric = parsedPrimary!;
    const improved = prevBest === null || isBetter(metric, prevBest, state.bestDirection);
    const keepTie = input.keep_on_tie === true && prevBest !== null && metric === prevBest;
    status = improved || keepTie ? "keep" : "discard";
  }

  // Build ASI
  const rawAsi: Record<string, unknown> =
    input.asi && typeof input.asi === "object" && !Array.isArray(input.asi)
      ? { ...input.asi }
      : {};
  if (typeof input.hypothesis === "string" && input.hypothesis.trim() && !rawAsi.hypothesis) {
    rawAsi.hypothesis = input.hypothesis.trim();
  }
  if (
    typeof input.revisits_run === "number" &&
    Number.isInteger(input.revisits_run) &&
    input.revisits_run > 0
  ) {
    rawAsi.revisits_run = input.revisits_run;
  }
  if (status === "crash" && !rawAsi.rollback_reason) {
    rawAsi.rollback_reason = spawned.timedOut
      ? `benchmark timeout (${formatDuration(durationSeconds)})`
      : `benchmark failed (exit ${spawned.exitCode})`;
  } else if (status === "checks_failed" && !rawAsi.rollback_reason) {
    rawAsi.rollback_reason = checksTimedOut
      ? `checks timeout (${formatDuration(checksDuration)})`
      : "checks.sh failed";
  }
  const mergedAsi = Object.keys(rawAsi).length > 0 ? rawAsi : undefined;

  const loopEndedAt = Date.now();
  const fullTiming: ExperimentTiming = {
    ...summarizeTiming(spans, iterationStart, loopEndedAt),
    ...(collector.warnings.length > 0 ? { warnings: [...collector.warnings] } : {}),
  };

  const secondaryMetrics = status === "crash" ? {} : parsedSecondary;
  const vcs = detectVcs(workDir);
  let commitSha = await getShortCommit(workDir, vcs);
  let vcsSummary = "";

  if (status === "keep") {
    const commitRes = await commitKeepChanges(
      workDir,
      description,
      { status, [state.metricName]: metric, ...secondaryMetrics },
      vcs,
    );
    if (!commitRes.committed) {
      return {
        ok: false,
        text:
          `❌ Winning run (${state.metricName}=${formatNum(metric, state.metricUnit)}) could not be committed to ${vcs.toUpperCase()} — ` +
          `aborting log to protect your working tree from being reverted by a later discard.${commitRes.summary}\n` +
          `Fix the VCS error (e.g. git user.name/user.email or hook failure) and re-run run_experiment.`,
        data: { vcsCommitFailed: true, metric },
      };
    }
    if (commitRes.commitSha) commitSha = commitRes.commitSha;
    vcsSummary += commitRes.summary;
  }

  const runNumber = state.results.length + 1;
  const runRecord: ExperimentRun = {
    run: runNumber,
    commit: commitSha,
    metric,
    metrics: secondaryMetrics,
    status,
    description,
    timestamp: loopEndedAt,
    segment: state.currentSegment,
    confidence: null,
    ...(mergedAsi ? { asi: mergedAsi } : {}),
    timing: fullTiming,
    metricName: state.metricName,
    metricUnit: state.metricUnit,
    direction: state.bestDirection,
  };

  state.results.push(runRecord);
  const confidence = computeConfidence(state.results, state.currentSegment, state.bestDirection);
  runRecord.confidence = confidence;

  ensureParentDir(jsonlPath);
  fs.appendFileSync(jsonlPath, JSON.stringify(runRecord) + "\n", "utf8");

  if (status !== "keep") {
    vcsSummary += await revertCodeChanges(workDir, status, vcs);
  }

  const segCount = currentSegmentRuns(state.results, state.currentSegment).length;
  const limitReached = cfg.maxIterations !== undefined && segCount >= cfg.maxIterations;
  const nextLoop = transitionLoopState(loopStateBefore, {
    type: "experiment_logged",
    limitReached,
    now: loopEndedAt,
  });
  writeLoopState(workDir, nextLoop);
  writeMarkdownDashboard(workDir);

  vcsSummary += await commitSessionFiles(workDir, runNumber, status, description, vcs);

  // Fire after hook + optional before hook for next iteration
  const snapshot = buildSessionSnapshot(state);
  const afterRes = await runSessionHook({
    event: "after",
    cwd: workDir,
    run_entry: runRecord as unknown as Record<string, unknown>,
    session: snapshot,
  });
  appendHookLogEntryIfConfigured(jsonlPath, "after", afterRes);
  const afterSteer = steerMessageFor("after", afterRes);

  let beforeSteer: string | null = null;
  if (!limitReached && nextLoop.phase === "running") {
    const beforeRes = await runSessionHook({
      event: "before",
      cwd: workDir,
      next_run: runNumber + 1,
      last_run: runRecord as unknown as Record<string, unknown>,
      session: snapshot,
    });
    appendHookLogEntryIfConfigured(jsonlPath, "before", beforeRes);
    beforeSteer = steerMessageFor("before", beforeRes);
  }

  // Format concise response
  const badge =
    status === "keep"
      ? "✅ KEEP"
      : status === "discard"
        ? "– DISCARD"
        : status === "checks_failed"
          ? "⚠️ CHECKS FAILED"
          : "💥 CRASH";

  let text = `${badge} #${runNumber}: ${description}\n`;

  if (spawned.timedOut) {
    text += `⏰ TIMEOUT after ${formatDuration(durationSeconds)}\n`;
  } else if (!benchmarkPassed) {
    text += `💥 Benchmark failed (exit code ${spawned.exitCode}) in ${formatDuration(durationSeconds)}\n`;
  } else if (checksTimedOut) {
    text += `⏰ Checks timeout (.auto/checks.sh) after ${formatDuration(checksDuration)}\n`;
  } else if (checksPass === false) {
    text += `💥 Checks failed (.auto/checks.sh) in ${formatDuration(checksDuration)}\n`;
  }

  const baseline = findBaselineMetric(state.results, state.currentSegment);
  if (baseline !== null) {
    text += `Baseline ${state.metricName}: ${formatNum(baseline, state.metricUnit)}`;
    if (segCount > 1 && (status === "keep" || status === "discard")) {
      const deltas: string[] = [];
      if (prevBest !== null && prevBest !== 0 && metric !== prevBest) {
        const pct = (((metric - prevBest) / Math.abs(prevBest)) * 100).toFixed(1);
        deltas.push(`${metric - prevBest > 0 ? "+" : ""}${pct}% vs best`);
      }
      if (baseline !== 0 && metric !== baseline) {
        const pct = (((metric - baseline) / Math.abs(baseline)) * 100).toFixed(1);
        deltas.push(`${metric - baseline > 0 ? "+" : ""}${pct}% vs baseline`);
      }
      text += ` | this: ${formatNum(metric, state.metricUnit)}${deltas.length ? ` (${deltas.join(", ")})` : ""}`;
    } else if (status === "keep") {
      text += " (new baseline)";
    }
    text += "\n";
  }

  const firstBase = firstComparableBaseline(
    state.results,
    state.metricName,
    state.metricUnit,
    state.bestDirection,
  );
  if (firstBase && firstBase.segment !== state.currentSegment && firstBase.metric !== 0 && status === "keep") {
    const pct = (((metric - firstBase.metric) / Math.abs(firstBase.metric)) * 100).toFixed(1);
    text += `Overall: ${metric - firstBase.metric >= 0 ? "+" : ""}${pct}% from first baseline\n`;
  }

  text += `⏱ ${timingSummary(fullTiming)}\n`;
  if (collector.warnings.length > 0) {
    text += `Timing notes: ${collector.warnings.join("; ")}\n`;
  }

  if (Object.keys(secondaryMetrics).length > 0) {
    const baseSec = findBaselineSecondary(state.results, state.currentSegment, state.secondaryMetrics);
    const parts = Object.entries(secondaryMetrics).map(([name, value]) => {
      const def = state.secondaryMetrics.find((m) => m.name === name);
      const unit = def?.unit ?? "";
      let part = `${name}: ${formatNum(value, unit)}`;
      const bv = baseSec[name];
      if (bv !== undefined && state.results.length > 1 && bv !== 0) {
        const pct = (((value - bv) / Math.abs(bv)) * 100).toFixed(1);
        part += ` (${value - bv > 0 ? "+" : ""}${pct}%)`;
      }
      return part;
    });
    text += `Secondary: ${parts.join("  ")}\n`;
  }

  if (status === "keep" && confidence !== null) {
    const confStr = confidence.toFixed(1);
    if (confidence >= 2.0) {
      text += `📊 Marginal confidence: ${confStr}× noise floor — gain over previous best is likely real\n`;
    } else if (confidence >= 1.0) {
      text += `📊 Marginal confidence: ${confStr}× noise floor — gain over previous best is marginal\n`;
    } else {
      text += `⚠️ Marginal confidence: ${confStr}× noise floor — gain over previous best is within noise. Consider a verification rerun.\n`;
    }
  }

  text += `(${segCount} experiments${cfg.maxIterations !== undefined ? ` / ${cfg.maxIterations} max` : ""})${vcsSummary}`;

  if (checksPass === false && checksOutput) {
    const checksTail = checksOutput.split("\n").slice(-40).join("\n");
    text += `\n\n--- .auto/checks.sh failure tail ---\n${checksTail}`;
  } else if (!benchmarkPassed && llmTrunc.content) {
    text += `\n\n--- benchmark output tail ---\n${llmTrunc.content}`;
    if (llmTrunc.truncated && spawned.fullOutputPath) {
      text += `\n[Full output: ${spawned.fullOutputPath}]`;
    }
  }

  if (afterSteer) text += `\n\n[after hook]\n${afterSteer}`;
  if (beforeSteer) text += `\n\n[before hook]\n${beforeSteer}`;

  if (limitReached) {
    text += `\n\n🛑 Maximum experiments reached (${cfg.maxIterations}). STOP the experiment loop now.`;
  } else {
    text +=
      "\n\nBefore choosing the next experiment, consider whether this result invalidates a previous discard's rollback reason. If so, name what changed and weigh a targeted retry; otherwise move on.";
  }

  return {
    ok: true,
    text,
    data: {
      run: runNumber,
      status,
      metric,
      commit: commitSha,
      confidence,
      limitReached,
      timing: fullTiming,
    },
  };
}

export type ControlAction = "pause" | "resume" | "stop" | "finalize" | "clear";

export function controlSession(
  cwd: string,
  action: ControlAction,
  reason?: string,
): ToolTextResult {
  const workDirError = validateWorkDir(cwd);
  if (workDirError) return { ok: false, text: `❌ ${workDirError}` };
  const workDir = resolveWorkDir(cwd);
  const current = readLoopState(workDir);

  switch (action) {
    case "pause": {
      const next = transitionLoopState(current, { type: "pause", reason });
      writeLoopState(workDir, next);
      writeMarkdownDashboard(workDir);
      return {
        ok: true,
        text: `⏸ Autoresearch paused (${next.pausedReason}). Resume with action="resume" or /autoresearch resume.`,
        data: { phase: next.phase },
      };
    }
    case "resume": {
      const next = transitionLoopState(current, { type: "resume" });
      writeLoopState(workDir, next);
      writeMarkdownDashboard(workDir);
      return {
        ok: true,
        text: `▶️ Autoresearch resumed (phase: running). Continue the experiment loop.`,
        data: { phase: next.phase },
      };
    }
    case "stop": {
      const next = transitionLoopState(current, { type: "deactivate" });
      writeLoopState(workDir, next);
      return {
        ok: true,
        text: "⏹ Autoresearch stopped (phase: inactive).",
        data: { phase: next.phase },
      };
    }
    case "finalize": {
      const next = transitionLoopState(current, { type: "finalize" });
      writeLoopState(workDir, next);
      writeMarkdownDashboard(workDir);
      return {
        ok: true,
        text: "🏁 Autoresearch marked finalized (loop stopped). Follow the `autoresearch-finalize` skill to split kept commits into clean branches.",
        data: { phase: next.phase },
      };
    }
    case "clear": {
      const candidates = sessionFileCandidates(workDir, "log");
      if (fs.existsSync(candidates.current)) fs.unlinkSync(candidates.current);
      if (candidates.legacy && fs.existsSync(candidates.legacy)) fs.unlinkSync(candidates.legacy);
      const next = transitionLoopState(current, { type: "clear" });
      writeLoopState(workDir, next);
      writeMarkdownDashboard(workDir);
      return {
        ok: true,
        text: "🧹 Cleared experiment log (.auto/log.jsonl) and paused session. Call init_experiment to start fresh.",
        data: { phase: next.phase },
      };
    }
    default:
      return {
        ok: false,
        text: `❌ Unknown autoresearch_control action: "${String(action)}". Expected one of: pause, resume, stop, finalize, clear.`,
      };
  }
}

export function getSessionStatus(cwd: string): ToolTextResult {
  const workDirError = validateWorkDir(cwd);
  if (workDirError) return { ok: false, text: `❌ ${workDirError}` };
  const workDir = resolveWorkDir(cwd);
  const jsonlPath = sessionFilePath(workDir, "log");
  const state = loadJsonlState(jsonlPath);
  const loopState = readLoopState(workDir);
  const segRuns = currentSegmentRuns(state.results, state.currentSegment);
  const baseline = findBaselineMetric(state.results, state.currentSegment);
  const best = findBestMetric(state.results, state.currentSegment, state.bestDirection);
  const confidence = computeConfidence(state.results, state.currentSegment, state.bestDirection);
  const card = buildInlineStatusCard(workDir);

  return {
    ok: true,
    text: card,
    data: {
      workDir,
      vcs: detectVcs(workDir),
      phase: loopState.phase,
      name: state.name,
      metricName: state.metricName,
      metricUnit: state.metricUnit,
      direction: state.bestDirection,
      segment: state.currentSegment,
      runs: segRuns.length,
      baseline,
      best,
      confidence,
    },
  };
}
