import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  appendPrevLearningToLog,
  firstComparableBaseline,
  reconstructJsonlState,
} from "../src/core/jsonl.ts";
import {
  computeConfidence,
  formatDelta,
  formatNum,
  isBetter,
  parseMetricLines,
} from "../src/core/metrics.ts";
import {
  readConfig,
  resolveWorkDir,
  sessionFilePath,
  validateWorkDir,
} from "../src/core/paths.ts";
import { isSessionPath } from "../src/core/vcs.ts";
import { summarizeTiming, TimingCollector, timingSummary } from "../src/core/timing.ts";
import type { ExperimentRun } from "../src/core/types.ts";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-auto-core-"));
}

describe("paths & config", () => {
  it("prefers .auto/ layout and falls back to legacy flat files when .auto/ absent", () => {
    const dir = makeTempDir();
    try {
      fs.writeFileSync(path.join(dir, "autoresearch.jsonl"), "{}\n");
      assert.equal(sessionFilePath(dir, "log"), path.join(dir, "autoresearch.jsonl"));

      // Writing .auto/state.json or .auto/dashboard.md must NOT orphan legacy autoresearch.jsonl
      fs.mkdirSync(path.join(dir, ".auto"));
      fs.writeFileSync(path.join(dir, ".auto", "state.json"), "{}\n");
      fs.writeFileSync(path.join(dir, ".auto", "dashboard.md"), "# dash\n");
      assert.equal(sessionFilePath(dir, "log"), path.join(dir, "autoresearch.jsonl"));

      // Creating a core .auto/ file switches to .auto/ layout
      fs.writeFileSync(path.join(dir, ".auto", "prompt.md"), "# test\n");
      assert.equal(sessionFilePath(dir, "log"), path.join(dir, ".auto", "log.jsonl"));

      assert.equal(isSessionPath(".auto/log.jsonl"), true);
      assert.equal(isSessionPath("autoresearch.jsonl"), true);
      assert.equal(isSessionPath("src/autoresearch.ts"), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves and validates workingDir from .auto/config.json", () => {
    const dir = makeTempDir();
    const sub = path.join(dir, "subproj");
    fs.mkdirSync(sub);
    try {
      fs.mkdirSync(path.join(dir, ".auto"));
      fs.writeFileSync(
        path.join(dir, ".auto", "config.json"),
        JSON.stringify({ workingDir: "./subproj", maxIterations: 15 }),
      );
      const cfg = readConfig(dir);
      assert.equal(cfg.maxIterations, 15);
      assert.equal(resolveWorkDir(dir), sub);
      assert.equal(validateWorkDir(dir), null);

      fs.writeFileSync(
        path.join(dir, ".auto", "config.json"),
        JSON.stringify({ workingDir: "./nonexistent" }),
      );
      assert.match(validateWorkDir(dir) ?? "", /does not exist/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("metrics & confidence", () => {
  it("parses METRIC lines, keeps last duplicate, and blocks prototype pollution keys", () => {
    const out = [
      "noise line",
      "METRIC latency_ms=120.5",
      "METRIC __proto__=999",
      "METRIC constructor=1",
      "METRIC latency_ms=98.25",
      "METRIC mem_kb=4096",
      "METRIC bad=NaN",
    ].join("\n");
    const parsed = parseMetricLines(out);
    assert.equal(parsed.get("latency_ms"), 98.25);
    assert.equal(parsed.get("mem_kb"), 4096);
    assert.equal(parsed.has("__proto__"), false);
    assert.equal(parsed.has("constructor"), false);
    assert.equal(parsed.has("bad"), false);
  });

  it("computes marginal confidence vs local noise floor", () => {
    const mk = (run: number, metric: number, status: ExperimentRun["status"]): ExperimentRun => ({
      run,
      commit: "abc1234",
      metric,
      metrics: {},
      status,
      description: `run ${run}`,
      timestamp: run * 1000,
      segment: 0,
      confidence: null,
    });
    const runs = [
      mk(1, 100, "keep"),
      mk(2, 101, "discard"),
      mk(3, 99.5, "keep"),
      mk(4, 100.5, "discard"),
      mk(5, 80, "keep"),
    ];
    const conf = computeConfidence(runs, 0, "lower");
    assert.ok(conf !== null && conf >= 2.0, `Expected strong confidence >= 2.0, got ${conf}`);
    assert.equal(isBetter(80, 99.5, "lower"), true);
    assert.equal(isBetter(80, 99.5, "higher"), false);
    assert.equal(formatNum(15586, "ms"), "15,586ms");
    assert.equal(formatDelta(80, 100), " (-20.0%)");
  });
});

describe("timing collector & summarizer", () => {
  it("parses custom spans, subtracts nested spans, and flags reserved names", () => {
    const t0 = 1_700_000_000_000;
    const collector = new TimingCollector(t0);
    collector.feed(
      [
        `TIMING start build ${t0 + 1000}`,
        `TIMING end build ${t0 + 6000}`,
        `TIMING start run_experiment ${t0 + 6000}`,
        `TIMING start bench ${t0 + 6000}`,
        `TIMING end bench ${t0 + 9000}`,
      ].join("\n") + "\n",
    );
    const spans = collector.finish(t0 + 10_000);
    spans.push({ name: "run_experiment", startedAt: t0, endedAt: t0 + 10_000, source: "automatic" });
    const summary = summarizeTiming(spans, t0 - 20_000, t0 + 10_000);

    assert.equal(summary.runSeconds, 10);
    assert.equal(summary.loopSeconds, 30);
    assert.equal(summary.longest?.name, "agent/other");
    assert.equal(summary.longest?.seconds, 20);
    assert.ok(collector.warnings.some((w) => w.includes("Reserved TIMING span name")));
    assert.match(timingSummary(summary), /Loop 30s · run 10s/);
  });
});

describe("jsonl reconstruction & prev_learning", () => {
  it("reconstructs multi-segment logs and finds first comparable baseline", () => {
    const lines = [
      JSON.stringify({ type: "config", name: "seg1", metricName: "ms", metricUnit: "ms", bestDirection: "lower" }),
      JSON.stringify({ run: 1, commit: "aaa1111", metric: 100, metrics: { mem_kb: 500 }, status: "keep", description: "base1", timestamp: 1 }),
      JSON.stringify({ run: 2, commit: "bbb2222", metric: 80, metrics: { mem_kb: 510 }, status: "keep", description: "win1", timestamp: 2 }),
      JSON.stringify({ type: "config", name: "seg2", metricName: "ms", metricUnit: "ms", bestDirection: "lower" }),
      JSON.stringify({ run: 3, commit: "ccc3333", metric: 75, metrics: {}, status: "keep", description: "base2", timestamp: 3 }),
    ].join("\n");

    const state = reconstructJsonlState(lines);
    assert.equal(state.currentSegment, 1);
    assert.equal(state.results.length, 3);
    assert.equal(state.results[2].segment, 1);
    const first = firstComparableBaseline(state.results, "ms", "ms", "lower");
    assert.equal(first?.run, 1);
    assert.equal(first?.metric, 100);
  });

  it("appends prev_learning into existing run ASI", () => {
    const dir = makeTempDir();
    try {
      const logPath = path.join(dir, "log.jsonl");
      fs.writeFileSync(
        logPath,
        JSON.stringify({ run: 1, status: "discard", metric: 50, description: "try A" }) + "\n",
      );
      assert.equal(appendPrevLearningToLog(logPath, 1, "cache miss dominated"), true);
      const state = reconstructJsonlState(fs.readFileSync(logPath, "utf8"));
      assert.equal(state.results[0].asi?.learning, "cache miss dominated");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
