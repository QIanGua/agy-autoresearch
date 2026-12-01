import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  appendHookLogEntryIfConfigured,
  runSessionHook,
  steerMessageFor,
} from "../src/core/hooks-runner.ts";
import {
  createInitialLoopState,
  evaluateStopDecision,
  readLoopState,
  transitionLoopState,
  writeLoopState,
} from "../src/core/state.ts";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-auto-state-"));
}

describe("loop state machine & Stop hook policy", () => {
  it("persists and transitions loop state cleanly", () => {
    const dir = makeTempDir();
    try {
      let s = readLoopState(dir);
      assert.equal(s.phase, "inactive");

      s = transitionLoopState(s, { type: "activate", resetTurns: true, now: 1000 });
      assert.equal(s.phase, "running");
      assert.equal(s.experimentsInTurn, 0);

      s = transitionLoopState(s, { type: "experiment_logged", limitReached: false, now: 2000 });
      assert.equal(s.experimentsInTurn, 1);

      writeLoopState(dir, s);
      const reloaded = readLoopState(dir);
      assert.equal(reloaded.phase, "running");
      assert.equal(reloaded.experimentsInTurn, 1);

      const paused = transitionLoopState(reloaded, { type: "pause", reason: "user", now: 3000 });
      assert.equal(paused.phase, "paused");
      assert.equal(paused.pausedReason, "user");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("continues only when running with an experiment logged in the turn", () => {
    const base = transitionLoopState(createInitialLoopState(1000), { type: "activate", now: 1000 });

    // Chat-only guard: no experiment logged -> do not continue
    const chatOnly = evaluateStopDecision({
      state: base,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: false,
      maxIterationsReached: false,
      consecutiveFailures: 0,
      maxConsecutiveFailures: null,
      maxAutoResumeTurns: 10,
    });
    assert.equal(chatOnly.shouldContinue, false);

    // Experiment logged -> continue
    const afterExp = transitionLoopState(base, { type: "experiment_logged", limitReached: false });
    const cont = evaluateStopDecision({
      state: afterExp,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: false,
      maxIterationsReached: false,
      consecutiveFailures: 0,
      maxConsecutiveFailures: null,
      maxAutoResumeTurns: 10,
    });
    assert.equal(cont.shouldContinue, true);

    // User canceled -> pause & stop
    const canceled = evaluateStopDecision({
      state: afterExp,
      terminationReason: "USER_CANCELED",
      fullyIdle: true,
      continuationActive: false,
      maxIterationsReached: false,
      consecutiveFailures: 0,
      maxConsecutiveFailures: null,
      maxAutoResumeTurns: 10,
    });
    assert.equal(canceled.shouldContinue, false);
    assert.ok(canceled.pauseOnStop);

    // Consecutive failures cap -> pause & stop
    const capped = evaluateStopDecision({
      state: afterExp,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: false,
      maxIterationsReached: false,
      consecutiveFailures: 5,
      maxConsecutiveFailures: 5,
      maxAutoResumeTurns: 10,
    });
    assert.equal(capped.shouldContinue, false);
    assert.ok(capped.pauseOnStop);
  });
});

describe("session iteration hooks (.auto/hooks/{before,after}.sh)", () => {
  it("executes executable before.sh with stdin JSON and logs hook telemetry", async () => {
    const dir = makeTempDir();
    try {
      const hooksDir = path.join(dir, ".auto", "hooks");
      fs.mkdirSync(hooksDir, { recursive: true });
      const script = path.join(hooksDir, "before.sh");
      fs.writeFileSync(
        script,
        `#!/usr/bin/env bash\nread -r payload\necho "Try SIMD next (received: \${#payload} bytes)"\n`,
      );
      fs.chmodSync(script, 0o755);

      const logPath = path.join(dir, ".auto", "log.jsonl");
      fs.writeFileSync(
        logPath,
        JSON.stringify({ type: "config", name: "demo", metricName: "ms", bestDirection: "lower" }) + "\n",
      );

      const res = await runSessionHook({
        event: "before",
        cwd: dir,
        next_run: 1,
        last_run: null,
        session: {
          metric_name: "ms",
          metric_unit: "ms",
          direction: "lower",
          baseline_metric: null,
          best_metric: null,
          run_count: 0,
          goal: "demo",
        },
      });

      assert.equal(res.fired, true);
      assert.equal(res.exitCode, 0);
      assert.match(steerMessageFor("before", res) ?? "", /Try SIMD next/);
      assert.equal(appendHookLogEntryIfConfigured(logPath, "before", res), true);

      const lines = fs.readFileSync(logPath, "utf8").trim().split("\n");
      assert.equal(lines.length, 2);
      const hookEntry = JSON.parse(lines[1]);
      assert.equal(hookEntry.type, "hook");
      assert.equal(hookEntry.stage, "before");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
