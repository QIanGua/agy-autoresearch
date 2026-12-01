import { firstSuccessfulRun } from "./jsonl.ts";
import type { ExperimentRun, MetricDef, MetricDirection } from "./types.ts";

const METRIC_LINE_PREFIX = "METRIC";
const DENIED_METRIC_NAMES = new Set(["__proto__", "constructor", "prototype"]);

export function parseMetricLines(output: string): Map<string, number> {
  const metrics = new Map<string, number>();
  const regex = new RegExp(`^${METRIC_LINE_PREFIX}\\s+([\\w.µ-]+)=(\\S+)\\s*$`, "gm");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(output)) !== null) {
    const name = match[1];
    if (DENIED_METRIC_NAMES.has(name)) continue;
    const value = Number(match[2]);
    if (Number.isFinite(value)) {
      metrics.set(name, value);
    }
  }
  return metrics;
}

export function isBetter(current: number, best: number, direction: MetricDirection): boolean {
  return direction === "lower" ? current < best : current > best;
}

export function currentSegmentRuns(
  results: readonly ExperimentRun[],
  segment: number,
): ExperimentRun[] {
  return results.filter((r) => r.segment === segment);
}

export function findBaselineMetric(
  results: readonly ExperimentRun[],
  segment: number,
): number | null {
  return firstSuccessfulRun(results, segment)?.metric ?? null;
}

export function findBestRun(
  results: readonly ExperimentRun[],
  segment: number,
  direction: MetricDirection,
): ExperimentRun | null {
  let best: ExperimentRun | null = null;
  for (const r of currentSegmentRuns(results, segment)) {
    if (r.status !== "keep" || !Number.isFinite(r.metric)) continue;
    if (best === null || isBetter(r.metric, best.metric, direction)) {
      best = r;
    }
  }
  return best;
}

export function findBestMetric(
  results: readonly ExperimentRun[],
  segment: number,
  direction: MetricDirection,
): number | null {
  return findBestRun(results, segment, direction)?.metric ?? null;
}

export function findBaselineSecondary(
  results: readonly ExperimentRun[],
  segment: number,
  defs: readonly MetricDef[],
): Record<string, number> {
  const baseline = firstSuccessfulRun(results, segment);
  if (!baseline) return {};
  const map: Record<string, number> = {};
  for (const def of defs) {
    const val = baseline.metrics[def.name];
    if (typeof val === "number" && Number.isFinite(val)) {
      map[def.name] = val;
    }
  }
  return map;
}

function sortedMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Marginal confidence score: |best_kept - prev_best_kept| / min(MAD, median step delta).
 * Returns null when fewer than 3 valid measurements exist or noise floor is zero.
 */
export function computeConfidence(
  results: readonly ExperimentRun[],
  segment: number,
  direction: MetricDirection,
): number | null {
  const cur = currentSegmentRuns(results, segment).filter(
    (r) => (r.status === "keep" || r.status === "discard") && Number.isFinite(r.metric) && r.metric > 0,
  );
  if (cur.length < 3) return null;

  const values = cur.map((r) => r.metric);
  const median = sortedMedian(values);
  const mad = sortedMedian(values.map((v) => Math.abs(v - median)));

  const stepDeltas: number[] = [];
  for (let i = 1; i < values.length; i++) {
    const d = Math.abs(values[i] - values[i - 1]);
    if (d > 0) stepDeltas.push(d);
  }
  const stepMedian = stepDeltas.length > 0 ? sortedMedian(stepDeltas) : 0;
  const noiseFloor = mad > 0 && stepMedian > 0 ? Math.min(mad, stepMedian) : mad || stepMedian;
  if (noiseFloor === 0) return null;

  const baseline = findBaselineMetric(results, segment);
  if (baseline === null) return null;

  let bestKept: number | null = null;
  let prevBestKept: number | null = null;
  for (const r of cur) {
    if (r.status === "keep" && r.metric > 0) {
      if (bestKept === null) {
        bestKept = r.metric;
      } else if (isBetter(r.metric, bestKept, direction)) {
        prevBestKept = bestKept;
        bestKept = r.metric;
      }
    }
  }
  if (bestKept === null || bestKept === baseline) return null;

  const reference = prevBestKept ?? baseline;
  return Math.abs(bestKept - reference) / noiseFloor;
}

export function formatNum(value: number | null, unit = ""): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  const formatted =
    Number.isInteger(value)
      ? Math.round(abs).toLocaleString("en-US")
      : abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${value < 0 ? "-" : ""}${formatted}${unit}`;
}

export function formatDelta(value: number, baseline: number | null): string {
  if (baseline === null || baseline === 0 || value === baseline) return "";
  const pct = ((value - baseline) / Math.abs(baseline)) * 100;
  const sign = pct > 0 ? "+" : "";
  return ` (${sign}${pct.toFixed(1)}%)`;
}

export function countConsecutiveFailures(
  results: readonly ExperimentRun[],
  segment: number,
): number {
  const cur = currentSegmentRuns(results, segment);
  let count = 0;
  for (let i = cur.length - 1; i >= 0; i--) {
    if (cur[i].status === "keep") break;
    count++;
  }
  return count;
}
