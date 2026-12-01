import * as fs from "node:fs";
import * as path from "node:path";
import type { AutoresearchConfig, HookStage } from "./types.ts";

export const AUTO_DIR = ".auto";

export type SessionFileKind =
  | "log"
  | "prompt"
  | "ideas"
  | "checks"
  | "measure"
  | "config"
  | "state"
  | "dashboard";

const CURRENT_HOOKS_DIR = "hooks";
const LEGACY_HOOKS_DIR = "autoresearch.hooks";

const SESSION_FILE_NAMES: Record<SessionFileKind, { current: string; legacy: string | null }> = {
  log:       { current: "log.jsonl",    legacy: "autoresearch.jsonl" },
  prompt:    { current: "prompt.md",    legacy: "autoresearch.md" },
  ideas:     { current: "ideas.md",     legacy: "autoresearch.ideas.md" },
  checks:    { current: "checks.sh",    legacy: "autoresearch.checks.sh" },
  measure:   { current: "measure.sh",   legacy: "autoresearch.sh" },
  config:    { current: "config.json",  legacy: "autoresearch.config.json" },
  state:     { current: "state.json",   legacy: null },
  dashboard: { current: "dashboard.md", legacy: null },
};

export interface SessionFileCandidates {
  current: string;
  legacy: string | null;
}

function currentSessionPath(dir: string, kind: SessionFileKind): string {
  return path.join(dir, AUTO_DIR, SESSION_FILE_NAMES[kind].current);
}

function legacySessionPath(dir: string, kind: SessionFileKind): string | null {
  const name = SESSION_FILE_NAMES[kind].legacy;
  return name ? path.join(dir, name) : null;
}

const CORE_LAYOUT_KINDS: readonly SessionFileKind[] = [
  "log",
  "prompt",
  "ideas",
  "checks",
  "measure",
  "config",
];

function currentLayoutExists(dir: string): boolean {
  for (const kind of CORE_LAYOUT_KINDS) {
    if (fs.existsSync(currentSessionPath(dir, kind))) return true;
  }
  return fs.existsSync(path.join(dir, AUTO_DIR, CURRENT_HOOKS_DIR));
}

export function sessionFileCandidates(dir: string, kind: SessionFileKind): SessionFileCandidates {
  return {
    current: currentSessionPath(dir, kind),
    legacy: legacySessionPath(dir, kind),
  };
}

export function sessionFilePath(dir: string, kind: SessionFileKind): string {
  const candidates = sessionFileCandidates(dir, kind);
  if (currentLayoutExists(dir)) return candidates.current;
  if (candidates.legacy && fs.existsSync(candidates.legacy)) return candidates.legacy;
  return candidates.current;
}

export function hookScriptPath(workDir: string, stage: HookStage): string {
  const current = path.join(workDir, AUTO_DIR, CURRENT_HOOKS_DIR, `${stage}.sh`);
  const legacy = path.join(workDir, LEGACY_HOOKS_DIR, `${stage}.sh`);
  if (currentLayoutExists(workDir)) return current;
  return fs.existsSync(legacy) ? legacy : current;
}

export function ensureParentDir(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

export function readConfig(sessionCwd: string): AutoresearchConfig {
  const configPath = sessionFilePath(sessionCwd, "config");
  if (!fs.existsSync(configPath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const cfg: AutoresearchConfig = {};
    if (typeof raw.workingDir === "string" && raw.workingDir.trim()) {
      cfg.workingDir = raw.workingDir.trim();
    }
    if (typeof raw.maxIterations === "number" && Number.isInteger(raw.maxIterations) && raw.maxIterations > 0) {
      cfg.maxIterations = raw.maxIterations;
    }
    if (typeof raw.compactEvery === "number" && Number.isInteger(raw.compactEvery) && raw.compactEvery > 0) {
      cfg.compactEvery = raw.compactEvery;
    }
    if (typeof raw.maxConsecutiveFailures === "number" && Number.isInteger(raw.maxConsecutiveFailures) && raw.maxConsecutiveFailures > 0) {
      cfg.maxConsecutiveFailures = raw.maxConsecutiveFailures;
    }
    if (typeof raw.maxAutoResumeTurns === "number" && Number.isInteger(raw.maxAutoResumeTurns) && raw.maxAutoResumeTurns > 0) {
      cfg.maxAutoResumeTurns = raw.maxAutoResumeTurns;
    }
    return cfg;
  } catch {
    return {};
  }
}

export function resolveWorkDir(sessionCwd: string): string {
  const cfg = readConfig(sessionCwd);
  if (!cfg.workingDir) return path.resolve(sessionCwd);
  return path.resolve(sessionCwd, cfg.workingDir);
}

export function validateWorkDir(sessionCwd: string): string | null {
  const workDir = resolveWorkDir(sessionCwd);
  if (!fs.existsSync(workDir)) {
    return `Configured workingDir does not exist: ${workDir}`;
  }
  try {
    if (!fs.statSync(workDir).isDirectory()) {
      return `Configured workingDir is not a directory: ${workDir}`;
    }
  } catch (err) {
    return `Unable to access workingDir ${workDir}: ${err instanceof Error ? err.message : String(err)}`;
  }
  return null;
}

export function hasSessionFiles(workDir: string): boolean {
  return (
    fs.existsSync(sessionFilePath(workDir, "log")) ||
    fs.existsSync(sessionFilePath(workDir, "prompt"))
  );
}
