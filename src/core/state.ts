import * as fs from "node:fs";
import { ensureParentDir, sessionFilePath } from "./paths.ts";
import type { LoopPhase, PersistedLoopState } from "./types.ts";

export function createInitialLoopState(now = Date.now()): PersistedLoopState {
  return {
    version: 1,
    phase: "inactive",
    autoResumeTurns: 0,
    experimentsInTurn: 0,
    lastRenderedRunCount: 0,
    iterationStartedAt: null,
    lastUpdatedAt: now,
  };
}

export function isLoopRunning(state: PersistedLoopState): boolean {
  return state.phase === "running" || state.phase === "idle";
}

export function readLoopState(workDir: string): PersistedLoopState {
  const statePath = sessionFilePath(workDir, "state");
  if (!fs.existsSync(statePath)) return createInitialLoopState();
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (!raw || typeof raw !== "object") return createInitialLoopState();
    const validPhases: LoopPhase[] = ["inactive", "idle", "running", "paused", "finalized"];
    const phase: LoopPhase = validPhases.includes(raw.phase) ? raw.phase : "inactive";
    return {
      version: 1,
      phase,
      autoResumeTurns: typeof raw.autoResumeTurns === "number" && raw.autoResumeTurns >= 0 ? raw.autoResumeTurns : 0,
      experimentsInTurn: typeof raw.experimentsInTurn === "number" && raw.experimentsInTurn >= 0 ? raw.experimentsInTurn : 0,
      lastRenderedRunCount: typeof raw.lastRenderedRunCount === "number" && raw.lastRenderedRunCount >= 0 ? raw.lastRenderedRunCount : 0,
      iterationStartedAt: typeof raw.iterationStartedAt === "number" ? raw.iterationStartedAt : null,
      lastUpdatedAt: typeof raw.lastUpdatedAt === "number" ? raw.lastUpdatedAt : Date.now(),
      ...(typeof raw.pausedReason === "string" ? { pausedReason: raw.pausedReason } : {}),
      ...(typeof raw.finalizedAt === "number" ? { finalizedAt: raw.finalizedAt } : {}),
    };
  } catch {
    return createInitialLoopState();
  }
}

export function writeLoopState(workDir: string, state: PersistedLoopState): void {
  const statePath = sessionFilePath(workDir, "state");
  ensureParentDir(statePath);
  const tmpPath = `${statePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, statePath);
}

export type LoopStateEvent =
  | { type: "activate"; now?: number; resetTurns?: boolean }
  | { type: "pause"; reason?: string; now?: number }
  | { type: "resume"; now?: number }
  | { type: "finalize"; now?: number }
  | { type: "clear"; now?: number }
  | { type: "deactivate"; now?: number }
  | { type: "experiment_logged"; limitReached: boolean; now?: number }
  | { type: "stop_continued"; now?: number }
  | { type: "rendered"; runCount: number; now?: number };

export function transitionLoopState(
  state: PersistedLoopState,
  event: LoopStateEvent,
): PersistedLoopState {
  const now = event.now ?? Date.now();
  switch (event.type) {
    case "activate":
      return {
        ...state,
        phase: "running",
        autoResumeTurns: event.resetTurns ? 0 : state.autoResumeTurns,
        experimentsInTurn: 0,
        iterationStartedAt: now,
        lastUpdatedAt: now,
        pausedReason: undefined,
        finalizedAt: undefined,
      };
    case "pause":
      return {
        ...state,
        phase: "paused",
        experimentsInTurn: 0,
        iterationStartedAt: null,
        lastUpdatedAt: now,
        pausedReason: event.reason ?? "Paused by user",
      };
    case "resume":
      return {
        ...state,
        phase: "running",
        experimentsInTurn: 0,
        iterationStartedAt: now,
        lastUpdatedAt: now,
        pausedReason: undefined,
      };
    case "finalize":
      return {
        ...state,
        phase: "finalized",
        experimentsInTurn: 0,
        iterationStartedAt: null,
        lastUpdatedAt: now,
        finalizedAt: now,
      };
    case "clear":
      return {
        ...state,
        phase: "paused",
        experimentsInTurn: 0,
        lastRenderedRunCount: 0,
        iterationStartedAt: null,
        lastUpdatedAt: now,
        pausedReason: "Cleared log.jsonl",
      };
    case "deactivate":
      return {
        ...createInitialLoopState(now),
        phase: "inactive",
      };
    case "experiment_logged":
      if (event.limitReached) {
        return {
          ...state,
          phase: "paused",
          experimentsInTurn: 0,
          iterationStartedAt: null,
          lastUpdatedAt: now,
          pausedReason: "maxIterations reached",
        };
      }
      return {
        ...state,
        phase: state.phase === "paused" || state.phase === "finalized" ? state.phase : "running",
        experimentsInTurn: state.experimentsInTurn + 1,
        iterationStartedAt: now,
        lastUpdatedAt: now,
      };
    case "stop_continued":
      return {
        ...state,
        phase: "running",
        autoResumeTurns: state.autoResumeTurns + 1,
        experimentsInTurn: 0,
        lastUpdatedAt: now,
      };
    case "rendered":
      return {
        ...state,
        lastRenderedRunCount: event.runCount,
        lastUpdatedAt: now,
      };
  }
}

export interface StopDecisionInput {
  state: PersistedLoopState;
  terminationReason: string;
  fullyIdle: boolean;
  continuationActive: boolean;
  maxIterationsReached: boolean;
  consecutiveFailures: number;
  maxConsecutiveFailures: number | null;
  maxAutoResumeTurns: number | null;
}

export interface StopDecision {
  shouldContinue: boolean;
  reason: string;
  pauseOnStop?: string;
}

const DEFAULT_MAX_AUTO_RESUME_TURNS = 200;

/**
 * Pure policy for Antigravity's Stop hook.
 * Prevents infinite loops on chat-only turns, user cancellation, errors, or hit caps.
 */
export function evaluateStopDecision(input: StopDecisionInput): StopDecision {
  const { state, terminationReason, fullyIdle } = input;

  if (state.phase !== "running") {
    return { shouldContinue: false, reason: `Loop phase is ${state.phase}` };
  }

  if (terminationReason === "USER_CANCELED") {
    return {
      shouldContinue: false,
      reason: "User canceled execution",
      pauseOnStop: "Paused on user cancellation",
    };
  }

  if (
    terminationReason === "ERROR" ||
    terminationReason === "MAX_INVOCATIONS" ||
    terminationReason === "MAX_FORCED_INVOCATIONS" ||
    terminationReason === "MAX_TOKEN_BUDGET_EXCEEDED" ||
    terminationReason === "TERMINAL_CUSTOM_HOOK"
  ) {
    return {
      shouldContinue: false,
      reason: `Stopped due to ${terminationReason}`,
      pauseOnStop: `Paused on ${terminationReason}`,
    };
  }

  if (terminationReason !== "NO_TOOL_CALL") {
    return {
      shouldContinue: false,
      reason: `Non-continuable terminationReason: ${terminationReason}`,
    };
  }

  if (!fullyIdle) {
    return { shouldContinue: false, reason: "Background tasks still running" };
  }

  if (input.maxIterationsReached) {
    return {
      shouldContinue: false,
      reason: "maxIterations reached",
      pauseOnStop: "maxIterations reached",
    };
  }

  if (
    input.maxConsecutiveFailures !== null &&
    input.consecutiveFailures >= input.maxConsecutiveFailures
  ) {
    return {
      shouldContinue: false,
      reason: `Reached ${input.consecutiveFailures} consecutive non-keep runs`,
      pauseOnStop: `Paused after ${input.consecutiveFailures} consecutive non-keep runs`,
    };
  }

  const turnCap = input.maxAutoResumeTurns ?? DEFAULT_MAX_AUTO_RESUME_TURNS;
  if (state.autoResumeTurns >= turnCap) {
    return {
      shouldContinue: false,
      reason: `Reached maxAutoResumeTurns (${turnCap})`,
      pauseOnStop: `Paused after ${turnCap} auto-resume turns`,
    };
  }

  // Chat-only guard: only auto-continue if at least one experiment was logged in this turn.
  // Prevents infinite continuation if the agent replies without running an experiment.
  if (state.experimentsInTurn === 0) {
    return {
      shouldContinue: false,
      reason: "No experiment logged in this turn (chat-only guard)",
    };
  }

  return {
    shouldContinue: true,
    reason: "Autoresearch loop active — proceed to next experiment",
  };
}
