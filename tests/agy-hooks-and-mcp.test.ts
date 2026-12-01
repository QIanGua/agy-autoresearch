import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { startDashboardServer } from "../src/core/dashboard-server.ts";
import { initExperiment, runExperiment } from "../src/core/runner.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runHookScript(scriptRel: string, payload: Record<string, unknown>): Record<string, unknown> {
  const out = execFileSync("node", [path.join(PLUGIN_ROOT, scriptRel)], {
    cwd: PLUGIN_ROOT,
    input: JSON.stringify(payload),
    encoding: "utf8",
  });
  return JSON.parse(out.trim()) as Record<string, unknown>;
}

describe("Antigravity lifecycle hooks (SessionStart, PostInvocation, Stop)", () => {
  it("stay silent when no .auto/ session exists", () => {
    const dir = makeTempDir("agy-auto-empty-");
    try {
      assert.deepEqual(runHookScript("hooks/session-start.ts", { cwd: dir }), {});
      assert.deepEqual(runHookScript("hooks/post-invocation.ts", { cwd: dir }), {});
      assert.deepEqual(
        runHookScript("hooks/stop.ts", { cwd: dir, terminationReason: "NO_TOOL_CALL", fullyIdle: true }),
        {},
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("inject summary on SessionStart, inline user_markdown on PostInvocation, and continue on Stop", async () => {
    const dir = makeTempDir("agy-auto-hooks-");
    try {
      await initExperiment({ cwd: dir, name: "Hook test", metric_name: "ms", metric_unit: "ms" });
      fs.mkdirSync(path.join(dir, ".auto"), { recursive: true });
      const measure = path.join(dir, ".auto", "measure.sh");
      fs.writeFileSync(measure, "#!/usr/bin/env bash\necho 'METRIC ms=42'\n");
      fs.chmodSync(measure, 0o755);

      // SessionStart injects summary + user_markdown
      const startOut = runHookScript("hooks/session-start.ts", { cwd: dir });
      const startSteps = startOut.injectSteps as Array<{ systemMessage: { systemMessage: string; metadata: { user_markdown: string } } }>;
      assert.equal(startSteps.length, 1);
      assert.match(startSteps[0].systemMessage.systemMessage, /Hook test/);
      assert.match(startSteps[0].systemMessage.metadata.user_markdown, /Running/);

      // Log an experiment
      await runExperiment({ cwd: dir, description: "baseline" });

      // PostInvocation emits UI-only card (empty systemMessage, non-empty user_markdown)
      const postOut = runHookScript("hooks/post-invocation.ts", { cwd: dir });
      const postSteps = postOut.injectSteps as Array<{ systemMessage: { systemMessage: string; metadata: { user_markdown: string } } }>;
      assert.equal(postSteps.length, 1);
      assert.equal(postSteps[0].systemMessage.systemMessage, "");
      assert.match(postSteps[0].systemMessage.metadata.user_markdown, /42ms/);

      // Second PostInvocation with no new runs is silent
      assert.deepEqual(runHookScript("hooks/post-invocation.ts", { cwd: dir }), {});

      // Stop hook returns decision: "continue"
      const stopOut = runHookScript("hooks/stop.ts", {
        cwd: dir,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false,
      });
      assert.equal(stopOut.decision, "continue");
      assert.match(String(stopOut.reason), /Autoresearch loop is active/);

      // Subsequent Stop without a new experiment is blocked by chat-only guard
      const stopAgain = runHookScript("hooks/stop.ts", {
        cwd: dir,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: true,
      });
      assert.deepEqual(stopAgain, {});

      // Stop with TERMINAL_STEP_TYPE never continues even after a new run
      await runExperiment({ cwd: dir, description: "run2" });
      assert.deepEqual(
        runHookScript("hooks/stop.ts", {
          cwd: dir,
          terminationReason: "TERMINAL_STEP_TYPE",
          fullyIdle: true,
        }),
        {},
      );

      // Stop with USER_CANCELED pauses the loop
      assert.deepEqual(
        runHookScript("hooks/stop.ts", {
          cwd: dir,
          terminationReason: "USER_CANCELED",
          fullyIdle: true,
        }),
        {},
      );
      const stateAfterCancel = JSON.parse(
        fs.readFileSync(path.join(dir, ".auto", "state.json"), "utf8"),
      );
      assert.equal(stateAfterCancel.phase, "paused");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MCP stdio server & live HTTP dashboard", () => {
  it("responds to initialize, tools/list, tools/call, and resources/read over stdio", async () => {
    const dir = makeTempDir("agy-auto-mcp-");
    const child = spawn("node", [path.join(PLUGIN_ROOT, "src/mcp/server.ts")], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: child.stdout });
    const pending = new Map<number, (msg: Record<string, unknown>) => void>();

    rl.on("line", (line) => {
      const msg = JSON.parse(line) as Record<string, unknown>;
      const id = msg.id as number;
      const resolve = pending.get(id);
      if (resolve) {
        pending.delete(id);
        resolve(msg);
      }
    });

    let nextId = 1;
    const rpc = (method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      const init = await rpc("initialize", { protocolVersion: "2025-03-26" });
      assert.equal((init.result as { serverInfo: { name: string } }).serverInfo.name, "agy-autoresearch");

      const list = await rpc("tools/list");
      const toolNames = ((list.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
      assert.ok(toolNames.includes("init_experiment"));
      assert.ok(toolNames.includes("run_experiment"));
      assert.ok(toolNames.includes("autoresearch_control"));

      const initCall = await rpc("tools/call", {
        name: "init_experiment",
        arguments: { cwd: dir, name: "MCP Test", metric_name: "ms", metric_unit: "ms" },
      });
      const initText = (initCall.result as { content: Array<{ text: string }> }).content[0].text;
      assert.match(initText, /Experiment initialized: "MCP Test"/);

      const summaryCall = await rpc("tools/call", {
        name: "autoresearch_summary",
        arguments: { cwd: dir },
      });
      assert.match(
        (summaryCall.result as { content: Array<{ text: string }> }).content[0].text,
        /Goal: MCP Test/,
      );

      const resRead = await rpc("resources/read", { uri: "autoresearch://dashboard" });
      assert.match(
        (resRead.result as { contents: Array<{ text: string }> }).contents[0].text,
        /# Autoresearch Dashboard: MCP Test/,
      );

      // Run experiment and control actions through MCP
      const measure = path.join(dir, ".auto", "measure.sh");
      fs.writeFileSync(measure, "#!/usr/bin/env bash\necho 'METRIC ms=33'\n");
      fs.chmodSync(measure, 0o755);

      const runCall = await rpc("tools/call", {
        name: "run_experiment",
        arguments: { cwd: dir, description: "mcp baseline" },
      });
      assert.match(
        (runCall.result as { content: Array<{ text: string }> }).content[0].text,
        /KEEP #1: mcp baseline/,
      );

      const badCtrl = await rpc("tools/call", {
        name: "autoresearch_control",
        arguments: { cwd: dir, action: "invalid_action" },
      });
      assert.equal((badCtrl.result as { isError?: boolean }).isError, true);

      // Missing cwd is rejected instead of writing into plugin root
      const missingCwd = await rpc("tools/call", {
        name: "autoresearch_status",
        arguments: {},
      });
      assert.equal((missingCwd.result as { isError?: boolean }).isError, true);
      assert.match(
        (missingCwd.result as { content: Array<{ text: string }> }).content[0].text,
        /Missing required `cwd`/,
      );
    } finally {
      rl.close();
      child.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves live HTML dashboard and jsonl log over HTTP", async () => {
    const dir = makeTempDir("agy-auto-dash-");
    try {
      await initExperiment({ cwd: dir, name: "Dashboard Live", metric_name: "ms" });
      const handle = await startDashboardServer(dir, 0);
      try {
        const htmlRes = await fetch(handle.url);
        assert.equal(htmlRes.status, 200);
        const html = await htmlRes.text();
        assert.match(html, /Dashboard Live/);

        const logRes = await fetch(`${handle.url}/autoresearch.jsonl`);
        assert.equal(logRes.status, 200);
        const logText = await logRes.text();
        assert.match(logText, /"Dashboard Live"/);
      } finally {
        await handle.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs standalone CLI help and status against an initialized session", async () => {
    const dir = makeTempDir("agy-auto-cli-");
    try {
      const helpOut = execFileSync("node", [path.join(PLUGIN_ROOT, "bin/agy-autoresearch.ts"), "help"], {
        encoding: "utf8",
      });
      assert.match(helpOut, /agy-autoresearch/);

      await initExperiment({ cwd: dir, name: "CLI Check", metric_name: "ms", metric_unit: "ms" });
      const statusOut = execFileSync(
        "node",
        [path.join(PLUGIN_ROOT, "bin/agy-autoresearch.ts"), "status", "--cwd", dir],
        { encoding: "utf8" },
      );
      assert.match(statusOut, /CLI Check/);
      assert.match(statusOut, /Running/);

      // Portable Node launcher executes hook cleanly
      const hookOut = execFileSync(
        "bash",
        [path.join(PLUGIN_ROOT, "scripts/run-node.sh"), "hooks/session-start.ts"],
        { cwd: PLUGIN_ROOT, input: JSON.stringify({ cwd: dir }), encoding: "utf8" },
      );
      const parsed = JSON.parse(hookOut.trim()) as { injectSteps: unknown[] };
      assert.equal(parsed.injectSteps.length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
