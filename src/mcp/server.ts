#!/usr/bin/env node
import { spawn } from "node:child_process";
import * as path from "node:path";
import {
  startDashboardServer,
  type DashboardServerHandle,
} from "../core/dashboard-server.ts";
import { resolveWorkDir, validateWorkDir } from "../core/paths.ts";
import {
  controlSession,
  getSessionStatus,
  initExperiment,
  runExperiment,
  type ControlAction,
} from "../core/runner.ts";
import {
  buildCompactionSummary,
  buildMarkdownDashboard,
  writeMarkdownDashboard,
} from "../core/summary.ts";
import { StdioMcpServer } from "./protocol.ts";

let activeDashboard: DashboardServerHandle | null = null;
let lastWorkDir: string | null = null;

function requireCwdArg(args: Record<string, unknown>): { cwd: string } | { error: string } {
  if (typeof args.cwd === "string" && args.cwd.trim()) {
    const resolved = path.resolve(args.cwd.trim());
    lastWorkDir = resolved;
    return { cwd: resolved };
  }
  return {
    error:
      "❌ Missing required `cwd` parameter. Pass the absolute path to the project workspace root (never omit `cwd` in plugin MCP tool calls).",
  };
}

function openBrowserBestEffort(url: string): void {
  try {
    const cmd =
      process.platform === "darwin"
        ? "open"
        : process.platform === "win32"
          ? "cmd"
          : "xdg-open";
    const cmdArgs = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    const child = spawn(cmd, cmdArgs, { detached: true, stdio: "ignore" });
    child.unref();
  } catch {
    // Non-fatal in headless or sandboxed environments
  }
}

export function createAutoresearchMcpServer(): StdioMcpServer {
  const server = new StdioMcpServer({
    name: "agy-autoresearch",
    version: "1.0.0",
  });

  server.registerTool({
    name: "init_experiment",
    description:
      "Initialize an autoresearch experiment session. Writes the config header to .auto/log.jsonl, activates the loop in .auto/state.json, and runs .auto/hooks/before.sh if present. Call again to re-initialize a new baseline segment when the optimization target changes.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Workspace directory path (defaults to current working directory).",
        },
        name: {
          type: "string",
          description: "Human-readable session goal or title.",
        },
        metric_name: {
          type: "string",
          description: "Primary metric key emitted as 'METRIC <metric_name>=<number>'.",
        },
        metric_unit: {
          type: "string",
          description: "Optional metric unit (e.g. 'ms', 's', 'kb', '%').",
        },
        direction: {
          type: "string",
          enum: ["lower", "higher"],
          description: "Whether lower or higher metric values are better (default: 'lower').",
        },
      },
      required: ["cwd", "name", "metric_name"],
    },
    handler: async (args) => {
      const parsedCwd = requireCwdArg(args);
      if ("error" in parsedCwd) return { text: parsedCwd.error, isError: true };
      const res = await initExperiment({
        cwd: parsedCwd.cwd,
        name: String(args.name ?? ""),
        metric_name: String(args.metric_name ?? ""),
        metric_unit: typeof args.metric_unit === "string" ? args.metric_unit : undefined,
        direction: args.direction === "higher" ? "higher" : "lower",
      });
      if (activeDashboard) activeDashboard.broadcastUpdate();
      return { text: res.text, isError: !res.ok };
    },
  });

  server.registerTool({
    name: "run_experiment",
    description:
      "Run an experiment (.auto/measure.sh by default) plus optional .auto/checks.sh, parse METRIC and TIMING lines, auto-decide keep/discard/crash/checks_failed, auto-commit or revert code in git/jj while preserving .auto/, log to .auto/log.jsonl, update .auto/dashboard.md, and fire .auto/hooks/{after,before}.sh.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute workspace directory path.",
        },
        description: {
          type: "string",
          description: "Concise description of what this experiment tests.",
        },
        command: {
          type: "string",
          description: "Optional command (omit to default to ./.auto/measure.sh).",
        },
        hypothesis: {
          type: "string",
          description: "Hypothesis being tested (persisted in ASI across reverts/compactions).",
        },
        prev_learning: {
          type: "string",
          description: "Key takeaway from the immediately preceding experiment.",
        },
        keep_on_tie: {
          type: "boolean",
          description: "Keep if metric ties current best (useful for code simplifications).",
        },
        revisits_run: {
          type: "integer",
          description: "Optional prior run number whose discarded idea is being revisited.",
        },
        asi: {
          type: "object",
          description: "Optional structured Agent-Specific Information (finding, next_action_hint, etc.).",
        },
        timeout_seconds: {
          type: "number",
          description: "Benchmark timeout in seconds (default: 600).",
        },
        checks_timeout_seconds: {
          type: "number",
          description: "Correctness checks timeout in seconds (default: 300).",
        },
      },
      required: ["cwd"],
    },
    handler: async (args) => {
      const parsedCwd = requireCwdArg(args);
      if ("error" in parsedCwd) return { text: parsedCwd.error, isError: true };
      const res = await runExperiment({
        cwd: parsedCwd.cwd,
        description: typeof args.description === "string" ? args.description : undefined,
        command: typeof args.command === "string" ? args.command : undefined,
        hypothesis: typeof args.hypothesis === "string" ? args.hypothesis : undefined,
        prev_learning: typeof args.prev_learning === "string" ? args.prev_learning : undefined,
        keep_on_tie: typeof args.keep_on_tie === "boolean" ? args.keep_on_tie : undefined,
        revisits_run: typeof args.revisits_run === "number" ? args.revisits_run : undefined,
        asi:
          args.asi && typeof args.asi === "object" && !Array.isArray(args.asi)
            ? (args.asi as Record<string, unknown>)
            : undefined,
        timeout_seconds: typeof args.timeout_seconds === "number" ? args.timeout_seconds : undefined,
        checks_timeout_seconds:
          typeof args.checks_timeout_seconds === "number" ? args.checks_timeout_seconds : undefined,
      });
      if (activeDashboard) activeDashboard.broadcastUpdate();
      return { text: res.text, isError: !res.ok };
    },
  });

  server.registerTool({
    name: "autoresearch_status",
    description:
      "Return the current autoresearch session status, baseline, best metric, marginal confidence, and latest run.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Absolute workspace directory path." },
      },
      required: ["cwd"],
    },
    handler: async (args) => {
      const parsedCwd = requireCwdArg(args);
      if ("error" in parsedCwd) return { text: parsedCwd.error, isError: true };
      const res = getSessionStatus(parsedCwd.cwd);
      return { text: res.text, isError: !res.ok };
    },
  });

  server.registerTool({
    name: "autoresearch_control",
    description:
      "Control the autoresearch loop lifecycle: pause, resume, stop, finalize, or clear .auto/log.jsonl.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Absolute workspace directory path." },
        action: {
          type: "string",
          enum: ["pause", "resume", "stop", "finalize", "clear"],
          description: "Lifecycle action to execute.",
        },
        reason: {
          type: "string",
          description: "Optional reason (used when pausing).",
        },
      },
      required: ["cwd", "action"],
    },
    handler: async (args) => {
      const parsedCwd = requireCwdArg(args);
      if ("error" in parsedCwd) return { text: parsedCwd.error, isError: true };
      const action = String(args.action) as ControlAction;
      const reason = typeof args.reason === "string" ? args.reason : undefined;
      const res = controlSession(parsedCwd.cwd, action, reason);
      if (activeDashboard) activeDashboard.broadcastUpdate();
      return { text: res.text, isError: !res.ok };
    },
  });

  server.registerTool({
    name: "autoresearch_export",
    description:
      "Generate .auto/dashboard.md (with Mermaid progression chart) and optionally start a live SSE browser dashboard server.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Absolute workspace directory path." },
        serve: {
          type: "boolean",
          description: "Start a local HTTP SSE live dashboard server (default: true).",
        },
        open_browser: {
          type: "boolean",
          description: "Attempt to open the live dashboard URL in the default browser (default: false).",
        },
      },
      required: ["cwd"],
    },
    handler: async (args) => {
      const parsedCwd = requireCwdArg(args);
      if ("error" in parsedCwd) return { text: parsedCwd.error, isError: true };
      const cwd = parsedCwd.cwd;
      const err = validateWorkDir(cwd);
      if (err) return { text: `❌ ${err}`, isError: true };
      const workDir = resolveWorkDir(cwd);
      const mdPath = writeMarkdownDashboard(workDir);

      const shouldServe = args.serve !== false;
      if (!shouldServe) {
        return { text: `📊 Markdown dashboard written to ${mdPath}` };
      }

      try {
        if (!activeDashboard || activeDashboard.workDir !== workDir) {
          if (activeDashboard) await activeDashboard.close();
          activeDashboard = await startDashboardServer(workDir);
        }
        if (args.open_browser === true) {
          openBrowserBestEffort(activeDashboard.url);
        }
        return {
          text:
            `📊 Live dashboard: ${activeDashboard.url} (SSE auto-updating)\n` +
            `📄 Markdown report: ${mdPath}`,
        };
      } catch (e) {
        return {
          text:
            `📄 Markdown report: ${mdPath}\n` +
            `⚠️ Could not bind local HTTP server: ${e instanceof Error ? e.message : String(e)}`,
        };
      }
    },
  });

  server.registerTool({
    name: "autoresearch_summary",
    description:
      "Build a deterministic lossless summary of persisted .auto/ state (goal, milestones, prompt.md, ideas.md, recent runs) for context recovery or /compact.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Absolute workspace directory path." },
      },
      required: ["cwd"],
    },
    handler: async (args) => {
      const parsedCwd = requireCwdArg(args);
      if ("error" in parsedCwd) return { text: parsedCwd.error, isError: true };
      const cwd = parsedCwd.cwd;
      const err = validateWorkDir(cwd);
      if (err) return { text: `❌ ${err}`, isError: true };
      const workDir = resolveWorkDir(cwd);
      return { text: buildCompactionSummary(workDir) };
    },
  });

  server.registerResource({
    uri: "autoresearch://summary",
    name: "Autoresearch Session Summary",
    description: "Deterministic lossless summary of the active autoresearch session.",
    mimeType: "text/markdown",
    reader: async () =>
      lastWorkDir
        ? buildCompactionSummary(resolveWorkDir(lastWorkDir))
        : "No workspace active yet. Call `autoresearch_status` or `init_experiment` with `cwd` first.",
  });

  server.registerResource({
    uri: "autoresearch://dashboard",
    name: "Autoresearch Markdown Dashboard",
    description: "Markdown dashboard with Mermaid metric chart and full experiment table.",
    mimeType: "text/markdown",
    reader: async () =>
      lastWorkDir
        ? buildMarkdownDashboard(resolveWorkDir(lastWorkDir))
        : "No workspace active yet. Call `autoresearch_status` or `init_experiment` with `cwd` first.",
  });

  return server;
}

// Run when invoked directly
const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isMain) {
  const server = createAutoresearchMcpServer();
  const shutdown = async () => {
    if (activeDashboard) {
      const handle = activeDashboard;
      activeDashboard = null;
      await handle.close();
    }
  };
  server.startStdio(async () => {
    await shutdown();
    process.exit(0);
  });
  process.on("SIGINT", async () => {
    await shutdown();
    process.exit(0);
  });
  process.on("SIGTERM", async () => {
    await shutdown();
    process.exit(0);
  });
}
