#!/usr/bin/env node
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { startDashboardServer } from "../src/core/dashboard-server.ts";
import { resolveWorkDir, validateWorkDir } from "../src/core/paths.ts";
import { controlSession, getSessionStatus, type ControlAction } from "../src/core/runner.ts";
import { buildCompactionSummary, writeMarkdownDashboard } from "../src/core/summary.ts";
import { detectVcs } from "../src/core/vcs.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function printHelp(): void {
  console.log(`agy-autoresearch — Autonomous experiment loop CLI for Google Antigravity

Usage:
  agy-autoresearch <command> [options]

Commands:
  status [--cwd <dir>]      Show current session status card
  summary [--cwd <dir>]     Print deterministic lossless session summary
  pause [reason]            Pause the active loop
  resume                    Resume a paused loop
  stop                      Stop and deactivate the loop
  finalize                  Mark loop finalized before running finalize.sh
  clear                     Clear .auto/log.jsonl and pause
  export [--port <n>]       Write .auto/dashboard.md and serve live SSE dashboard
  install                   Install plugin symlink into ~/.gemini/config/plugins/agy-autoresearch
  doctor                    Verify Node version, plugin manifests, hooks, and VCS
  help                      Show this help message
`);
}

function parseCwd(args: string[]): { cwd: string; rest: string[] } {
  let cwd = process.cwd();
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--cwd" && args[i + 1]) {
      cwd = path.resolve(args[++i]);
    } else {
      rest.push(args[i]);
    }
  }
  return { cwd, rest };
}

async function runDoctor(cwd: string): Promise<number> {
  let failures = 0;
  const check = (label: string, ok: boolean, detail: string) => {
    console.log(`${ok ? "✓" : "✗"} ${label}: ${detail}`);
    if (!ok) failures++;
  };

  const [major, minor] = process.versions.node.split(".").map(Number);
  check("Node.js", major > 22 || (major === 22 && minor >= 18), `v${process.versions.node}`);

  for (const rel of [
    "plugin.json",
    ".antigravity-plugin/plugin.json",
    "mcp_config.json",
    "hooks.json",
  ]) {
    const full = path.join(PLUGIN_ROOT, rel);
    try {
      JSON.parse(fs.readFileSync(full, "utf8"));
      check(rel, true, "valid JSON");
    } catch (e) {
      check(rel, false, e instanceof Error ? e.message : String(e));
    }
  }

  const installedPath = path.join(os.homedir(), ".gemini", "config", "plugins", "agy-autoresearch");
  check(
    "Plugin install",
    fs.existsSync(installedPath),
    fs.existsSync(installedPath) ? installedPath : `not installed (run: agy-autoresearch install)`,
  );

  check("Workspace VCS", true, `${detectVcs(cwd)} (${cwd})`);
  return failures === 0 ? 0 : 1;
}

async function main(): Promise<void> {
  const { cwd, rest } = parseCwd(process.argv.slice(2));
  const cmd = rest[0] ?? "help";

  if (cmd === "help" || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }

  if (cmd === "doctor") {
    process.exitCode = await runDoctor(cwd);
    return;
  }

  if (cmd === "install") {
    const targetDir = path.join(os.homedir(), ".gemini", "config", "plugins");
    const targetLink = path.join(targetDir, "agy-autoresearch");
    fs.mkdirSync(targetDir, { recursive: true });
    if (fs.existsSync(targetLink) || fs.lstatSync(targetLink, { throwIfNoEntry: false })) {
      fs.rmSync(targetLink, { recursive: true, force: true });
    }
    fs.symlinkSync(PLUGIN_ROOT, targetLink);
    console.log(`✓ Installed agy-autoresearch plugin symlink: ${targetLink} -> ${PLUGIN_ROOT}`);
    return;
  }

  const workDirErr = validateWorkDir(cwd);
  if (workDirErr) {
    console.error(`❌ ${workDirErr}`);
    process.exitCode = 1;
    return;
  }
  const workDir = resolveWorkDir(cwd);

  if (cmd === "status") {
    const res = getSessionStatus(cwd);
    console.log(res.text);
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (cmd === "summary") {
    console.log(buildCompactionSummary(workDir));
    return;
  }

  if (cmd === "pause" || cmd === "resume" || cmd === "stop" || cmd === "finalize" || cmd === "clear") {
    const reason = rest.slice(1).join(" ").trim() || undefined;
    const res = controlSession(cwd, cmd as ControlAction, reason);
    console.log(res.text);
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (cmd === "export") {
    const portIdx = rest.indexOf("--port");
    const port = portIdx >= 0 && rest[portIdx + 1] ? Number(rest[portIdx + 1]) : 0;
    const mdPath = writeMarkdownDashboard(workDir);
    const handle = await startDashboardServer(workDir, Number.isFinite(port) ? port : 0);
    console.log(`📊 Live dashboard: ${handle.url}`);
    console.log(`📄 Markdown report: ${mdPath}`);
    console.log("Press Ctrl+C to stop.");
    process.on("SIGINT", async () => {
      await handle.close();
      process.exit(0);
    });
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exitCode = 1;
}

void main();
