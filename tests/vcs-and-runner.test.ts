import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { loadJsonlState } from "../src/core/jsonl.ts";
import { controlSession, initExperiment, runExperiment } from "../src/core/runner.ts";
import { detectVcs, revertCodeChanges } from "../src/core/vcs.ts";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeMeasureScript(dir: string, scriptBody: string): void {
  const autoDir = path.join(dir, ".auto");
  fs.mkdirSync(autoDir, { recursive: true });
  const p = path.join(autoDir, "measure.sh");
  fs.writeFileSync(p, `#!/usr/bin/env bash\nset -euo pipefail\n${scriptBody}\n`);
  fs.chmodSync(p, 0o755);
}

describe("runner end-to-end in Git repository", () => {
  it("keeps improvements, reverts discards/checks_failed while preserving .auto/, and writes dashboard.md", async () => {
    const dir = makeTempDir("agy-auto-git-");
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
      fs.writeFileSync(path.join(dir, "value.txt"), "100\n");
      execFileSync("git", ["add", "."], { cwd: dir });
      execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });

      assert.equal(detectVcs(dir), "git");

      const initRes = await initExperiment({
        cwd: dir,
        name: "Optimize value",
        metric_name: "score_ms",
        metric_unit: "ms",
        direction: "lower",
      });
      assert.equal(initRes.ok, true);

      writeMeasureScript(dir, `val=$(cat value.txt)\necho "METRIC score_ms=$val"\necho "METRIC mem_kb=256"`);

      // Run 1: baseline (100) -> keep
      const r1 = await runExperiment({ cwd: dir, description: "baseline" });
      assert.equal(r1.ok, true);
      assert.equal(r1.data?.status, "keep");
      assert.equal(r1.data?.metric, 100);

      // Run 2: improvement (75) -> keep + git commit
      fs.writeFileSync(path.join(dir, "value.txt"), "75\n");
      const r2 = await runExperiment({
        cwd: dir,
        description: "faster path",
        hypothesis: "reduces work",
        prev_learning: "baseline stable at 100",
      });
      assert.equal(r2.ok, true);
      assert.equal(r2.data?.status, "keep");
      assert.equal(fs.readFileSync(path.join(dir, "value.txt"), "utf8").trim(), "75");

      // Run 3: regression (120) -> discard + revert value.txt back to 75, .auto/ preserved
      fs.writeFileSync(path.join(dir, "value.txt"), "120\n");
      const r3 = await runExperiment({ cwd: dir, description: "slower path" });
      assert.equal(r3.ok, true);
      assert.equal(r3.data?.status, "discard");
      assert.equal(fs.readFileSync(path.join(dir, "value.txt"), "utf8").trim(), "75");

      // Run 4: checks.sh fails -> checks_failed + revert
      const checksPath = path.join(dir, ".auto", "checks.sh");
      fs.writeFileSync(checksPath, "#!/usr/bin/env bash\necho 'test failed' >&2\nexit 1\n");
      fs.chmodSync(checksPath, 0o755);
      fs.writeFileSync(path.join(dir, "value.txt"), "50\n");
      const r4 = await runExperiment({ cwd: dir, description: "breaks tests" });
      assert.equal(r4.ok, true);
      assert.equal(r4.data?.status, "checks_failed");
      assert.equal(fs.readFileSync(path.join(dir, "value.txt"), "utf8").trim(), "75");

      // Verify log.jsonl has all 4 runs and dashboard.md has Mermaid chart
      const state = loadJsonlState(path.join(dir, ".auto", "log.jsonl"));
      assert.equal(state.results.length, 4);
      assert.equal(state.results[0].asi?.learning, "baseline stable at 100");
      const dash = fs.readFileSync(path.join(dir, ".auto", "dashboard.md"), "utf8");
      assert.match(dash, /xychart-beta/);
      assert.match(dash, /faster path/);

      // Clear & pause
      const cleared = controlSession(dir, "clear");
      assert.equal(cleared.ok, true);
      assert.equal(fs.existsSync(path.join(dir, ".auto", "log.jsonl")), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects passing benchmark missing primary METRIC without logging or reverting", async () => {
    const dir = makeTempDir("agy-auto-fmt-");
    try {
      await initExperiment({ cwd: dir, name: "Fmt test", metric_name: "total_ms", direction: "lower" });
      writeMeasureScript(dir, `echo "METRIC other_ms=42"`);
      const res = await runExperiment({ cwd: dir, description: "missing metric" });
      assert.equal(res.ok, false);
      assert.match(res.text, /Incompatible benchmark output/);
      const state = loadJsonlState(path.join(dir, ".auto", "log.jsonl"));
      assert.equal(state.results.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runner end-to-end in Jujutsu (jj) colocated repository", () => {
  it("commits kept changes and restores discarded changes while preserving .auto/", async () => {
    const dir = makeTempDir("agy-auto-jj-");
    try {
      execFileSync("jj", ["--no-pager", "git", "init", "--colocate", dir]);
      fs.writeFileSync(path.join(dir, "value.txt"), "200\n");
      execFileSync("jj", ["--no-pager", "commit", "-m", "initial"], { cwd: dir });

      assert.equal(detectVcs(dir), "jj");

      const initRes = await initExperiment({
        cwd: dir,
        name: "JJ optimization",
        metric_name: "time_ms",
        metric_unit: "ms",
        direction: "lower",
      });
      assert.equal(initRes.ok, true);

      writeMeasureScript(dir, `val=$(cat value.txt)\necho "METRIC time_ms=$val"`);

      // Baseline (200) -> keep
      const r1 = await runExperiment({ cwd: dir, description: "baseline" });
      assert.equal(r1.ok, true);
      assert.equal(r1.data?.status, "keep");

      // Improvement (150) -> keep + jj commit
      fs.writeFileSync(path.join(dir, "value.txt"), "150\n");
      const r2 = await runExperiment({ cwd: dir, description: "jj speedup" });
      assert.equal(r2.ok, true);
      assert.equal(r2.data?.status, "keep");
      assert.equal(fs.readFileSync(path.join(dir, "value.txt"), "utf8").trim(), "150");

      // Regression (300) -> discard + jj restore back to 150, .auto/ intact
      fs.writeFileSync(path.join(dir, "value.txt"), "300\n");
      const r3 = await runExperiment({ cwd: dir, description: "jj regression" });
      assert.equal(r3.ok, true);
      assert.equal(r3.data?.status, "discard");
      assert.equal(fs.readFileSync(path.join(dir, "value.txt"), "utf8").trim(), "150");

      const state = loadJsonlState(path.join(dir, ".auto", "log.jsonl"));
      assert.equal(state.results.length, 3);
      assert.equal(state.results[2].status, "discard");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reverts staged/untracked code cleanly on an unborn-HEAD Git repo while preserving .auto/", async () => {
    const dir = makeTempDir("agy-auto-unborn-");
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      fs.mkdirSync(path.join(dir, ".auto"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".auto", "prompt.md"), "# keep me\n");
      fs.writeFileSync(path.join(dir, "bad.txt"), "revert me\n");
      execFileSync("git", ["add", "bad.txt"], { cwd: dir });

      const msg = await revertCodeChanges(dir, "crash", "git");
      assert.match(msg, /reverted code changes/);
      assert.equal(fs.existsSync(path.join(dir, "bad.txt")), false);
      assert.equal(fs.existsSync(path.join(dir, ".auto", "prompt.md")), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finalize.sh works on detached HEAD (jj-style) and filenames with spaces", () => {
    const dir = makeTempDir("agy-auto-fin-");
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
      fs.writeFileSync(path.join(dir, "a.txt"), "base\n");
      fs.writeFileSync(path.join(dir, "my file.txt"), "base\n");
      execFileSync("git", ["add", "."], { cwd: dir });
      execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: dir });
      const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();

      // Switch to detached HEAD (mirrors Jujutsu colocated repo)
      execFileSync("git", ["checkout", "--detach", "-q", "HEAD"], { cwd: dir });

      fs.writeFileSync(path.join(dir, "a.txt"), "opt1\n");
      execFileSync("git", ["add", "a.txt"], { cwd: dir });
      execFileSync("git", ["commit", "-q", "-m", "opt a"], { cwd: dir });
      const c1 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();

      fs.writeFileSync(path.join(dir, "my file.txt"), "opt2\n");
      execFileSync("git", ["add", "my file.txt"], { cwd: dir });
      execFileSync("git", ["commit", "-q", "-m", "opt spaced file"], { cwd: dir });
      const c2 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();

      const groupsPath = path.join(dir, "groups.json");
      fs.writeFileSync(
        groupsPath,
        JSON.stringify({
          base: baseSha,
          trunk: "main",
          final_tree: c2,
          goal: "speed",
          groups: [
            { title: "Optimize a", body: "Metric: 100ms -> 80ms (-20%)", last_commit: c1, slug: "opt-a" },
            { title: "Optimize spaced", body: "Metric: 80ms -> 60ms (-25%)", last_commit: c2, slug: "opt-spaced" },
          ],
        }),
      );

      const out = execFileSync(
        "bash",
        [path.join(PLUGIN_ROOT, "skills/autoresearch-finalize/finalize.sh"), groupsPath],
        { cwd: dir, encoding: "utf8" },
      );
      assert.match(out, /All checks passed/);
      // Detached HEAD restored
      assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim(), c2);
      // Both independent branches created
      const branches = execFileSync("git", ["branch", "--list", "autoresearch/speed/*"], {
        cwd: dir,
        encoding: "utf8",
      });
      assert.match(branches, /01-opt-a/);
      assert.match(branches, /02-opt-spaced/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
