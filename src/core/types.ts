export type MetricDirection = "lower" | "higher";

export type ExperimentStatus = "keep" | "discard" | "crash" | "checks_failed";

export type LoopPhase = "inactive" | "idle" | "running" | "paused" | "finalized";

export type HookStage = "before" | "after";

export type VcsKind = "jj" | "git" | "none";

export interface TimingSpan {
  name: string;
  startedAt: number;
  endedAt: number;
  source: "custom" | "automatic";
}

export interface ExperimentTiming {
  loopSeconds?: number;
  runSeconds: number;
  checksSeconds: number;
  spans: TimingSpan[];
  longest?: { name: string; seconds: number };
  warnings?: string[];
}

export interface MetricDef {
  name: string;
  unit: string;
}

export interface ExperimentRun {
  run: number;
  commit: string;
  metric: number;
  metrics: Record<string, number>;
  status: ExperimentStatus;
  description: string;
  timestamp: number;
  segment: number;
  confidence: number | null;
  asi?: Record<string, unknown>;
  timing?: ExperimentTiming;
  metricName?: string;
  metricUnit?: string;
  direction?: MetricDirection;
}

export interface ReconstructedState {
  name: string | null;
  metricName: string;
  metricUnit: string;
  bestDirection: MetricDirection;
  currentSegment: number;
  results: ExperimentRun[];
  secondaryMetrics: MetricDef[];
}

export interface AutoresearchConfig {
  workingDir?: string;
  maxIterations?: number;
  compactEvery?: number;
  maxConsecutiveFailures?: number;
  maxAutoResumeTurns?: number;
}

export interface PersistedLoopState {
  version: 1;
  phase: LoopPhase;
  autoResumeTurns: number;
  experimentsInTurn: number;
  lastRenderedRunCount: number;
  iterationStartedAt: number | null;
  lastUpdatedAt: number;
  pausedReason?: string;
  finalizedAt?: number;
}

export interface SessionSnapshot {
  metric_name: string;
  metric_unit: string;
  direction: MetricDirection;
  baseline_metric: number | null;
  best_metric: number | null;
  run_count: number;
  goal: string;
}
