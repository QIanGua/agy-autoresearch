import * as fs from "node:fs";
import { parseTiming } from "./timing.ts";
import type { ExperimentRun, ExperimentStatus, MetricDirection, ReconstructedState } from "./types.ts";

export type JsonlEntry = Record<string, unknown>;

export interface ConfigEntry extends JsonlEntry {
  type: "config";
  name?: string;
  metricName?: string;
  metricUnit?: string;
  bestDirection?: MetricDirection;
}

export interface RunEntry extends JsonlEntry {
  run: number;
}

const DEFAULT_METRIC_NAME = "metric";
const DEFAULT_METRIC_UNIT = "";
const DEFAULT_DIRECTION: MetricDirection = "lower";

function isObjectRecord(value: unknown): value is JsonlEntry {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function inferMetricUnit(name: string): string {
  if (name.endsWith("µs")) return "µs";
  if (name.endsWith("_ms")) return "ms";
  if (name.endsWith("_s") || name.endsWith("_sec")) return "s";
  if (name.endsWith("_kb")) return "kb";
  if (name.endsWith("_mb")) return "mb";
  return "";
}

function metricMapFrom(value: unknown): Record<string, number> {
  if (!isObjectRecord(value)) return {};
  const metrics: Record<string, number> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "number" && Number.isFinite(v)) metrics[k] = v;
  }
  return metrics;
}

function statusFrom(value: unknown): ExperimentStatus {
  if (value === "discard" || value === "crash" || value === "checks_failed") return value;
  return "keep";
}

function directionFrom(value: unknown): MetricDirection {
  return value === "higher" ? "higher" : DEFAULT_DIRECTION;
}

export function parseJsonlEntry(line: string): JsonlEntry | null {
  try {
    const parsed = JSON.parse(line);
    return isObjectRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function isConfigEntry(entry: unknown): entry is ConfigEntry {
  return isObjectRecord(entry) && entry.type === "config";
}

export function isRunEntry(entry: unknown): entry is RunEntry {
  return isObjectRecord(entry) && typeof entry.run === "number";
}

export function hasConfigHeader(jsonlContent: string): boolean {
  for (const line of jsonlContent.split("\n")) {
    if (!line.trim()) continue;
    if (isConfigEntry(parseJsonlEntry(line))) return true;
  }
  return false;
}

export function extractSessionName(jsonlContent: string): string {
  for (const line of jsonlContent.split("\n")) {
    if (!line.trim()) continue;
    const entry = parseJsonlEntry(line);
    if (isConfigEntry(entry) && typeof entry.name === "string" && entry.name.trim()) {
      return entry.name.trim();
    }
  }
  return "Autoresearch";
}

export function firstSuccessfulRun(
  runs: readonly ExperimentRun[],
  segment: number,
): ExperimentRun | undefined {
  return runs.find((r) => r.segment === segment && r.status === "keep" && Number.isFinite(r.metric));
}

export function firstComparableBaseline(
  runs: readonly ExperimentRun[],
  metricName: string,
  metricUnit: string,
  direction: MetricDirection,
): ExperimentRun | undefined {
  return runs.find(
    (r) =>
      r.status === "keep" &&
      Number.isFinite(r.metric) &&
      r.metricName === metricName &&
      r.metricUnit === metricUnit &&
      r.direction === direction,
  );
}

export function reconstructJsonlState(jsonlContent: string): ReconstructedState {
  const state: ReconstructedState = {
    name: null,
    metricName: DEFAULT_METRIC_NAME,
    metricUnit: DEFAULT_METRIC_UNIT,
    bestDirection: DEFAULT_DIRECTION,
    currentSegment: 0,
    results: [],
    secondaryMetrics: [],
  };
  let segment = 0;

  for (const line of jsonlContent.split("\n")) {
    if (!line.trim()) continue;
    const entry = parseJsonlEntry(line);
    if (!entry) continue;

    if (isConfigEntry(entry)) {
      if (typeof entry.name === "string") state.name = entry.name;
      if (typeof entry.metricName === "string") state.metricName = entry.metricName;
      if (typeof entry.metricUnit === "string") state.metricUnit = entry.metricUnit;
      state.bestDirection = directionFrom(entry.bestDirection);
      if (state.results.length > 0) {
        segment++;
        state.secondaryMetrics = [];
      }
      state.currentSegment = segment;
      continue;
    }

    if (!isRunEntry(entry)) continue;

    const metrics = metricMapFrom(entry.metrics);
    const run: ExperimentRun = {
      run: typeof entry.run === "number" ? entry.run : state.results.length + 1,
      commit: typeof entry.commit === "string" ? entry.commit : "",
      metric: typeof entry.metric === "number" ? entry.metric : 0,
      metrics,
      status: statusFrom(entry.status),
      description: typeof entry.description === "string" ? entry.description : "",
      timestamp: typeof entry.timestamp === "number" ? entry.timestamp : 0,
      segment,
      confidence: typeof entry.confidence === "number" ? entry.confidence : null,
      asi: isObjectRecord(entry.asi) ? entry.asi : undefined,
      timing: parseTiming(entry.timing),
      metricName: state.metricName,
      metricUnit: state.metricUnit,
      direction: state.bestDirection,
    };
    state.results.push(run);

    for (const name of Object.keys(metrics)) {
      if (!state.secondaryMetrics.some((m) => m.name === name)) {
        state.secondaryMetrics.push({ name, unit: inferMetricUnit(name) });
      }
    }
  }

  return state;
}

export function loadJsonlState(jsonlPath: string): ReconstructedState {
  if (!fs.existsSync(jsonlPath)) return reconstructJsonlState("");
  try {
    return reconstructJsonlState(fs.readFileSync(jsonlPath, "utf8"));
  } catch {
    return reconstructJsonlState("");
  }
}

export function readLastRunEntry(jsonlPath: string): Record<string, unknown> | null {
  if (!fs.existsSync(jsonlPath)) return null;
  try {
    const lines = fs.readFileSync(jsonlPath, "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i]?.trim();
      if (!trimmed) continue;
      const entry = parseJsonlEntry(trimmed);
      if (entry && isRunEntry(entry)) return entry;
    }
  } catch {
    // ignore
  }
  return null;
}

export function appendPrevLearningToLog(
  jsonlPath: string,
  runNumber: number,
  learning: string,
): boolean {
  if (!fs.existsSync(jsonlPath)) return false;
  try {
    const lines = fs.readFileSync(jsonlPath, "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]?.trim();
      if (!line) continue;
      const parsed = parseJsonlEntry(line);
      if (parsed && parsed.run === runNumber) {
        const existingAsi = isObjectRecord(parsed.asi) ? parsed.asi : {};
        parsed.asi = { ...existingAsi, learning };
        lines[i] = JSON.stringify(parsed);
        const tmpPath = `${jsonlPath}.tmp.${process.pid}`;
        fs.writeFileSync(tmpPath, lines.join("\n"), "utf8");
        fs.renameSync(tmpPath, jsonlPath);
        return true;
      }
    }
  } catch {
    // best-effort
  }
  return false;
}
