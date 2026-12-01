#!/usr/bin/env node
import { hasSessionFiles, resolveWorkDir, validateWorkDir } from "../src/core/paths.ts";
import { buildCompactionSummary, buildInlineStatusCard } from "../src/core/summary.ts";
import { readLoopState, transitionLoopState, writeLoopState } from "../src/core/state.ts";
import { loadJsonlState } from "../src/core/jsonl.ts";
import { sessionFilePath } from "../src/core/paths.ts";

interface SessionStartInput {
  cwd?: string;
  workspacePaths?: string[];
}

async function readStdinJson<T>(): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return {} as T;
  }
}

async function main(): Promise<void> {
  const input = await readStdinJson<SessionStartInput>();
  const sessionCwd =
    (typeof input.cwd === "string" && input.cwd) ||
    (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) ||
    "";

  if (!sessionCwd || validateWorkDir(sessionCwd) !== null) {
    process.stdout.write("{}\n");
    return;
  }

  const workDir = resolveWorkDir(sessionCwd);
  if (!hasSessionFiles(workDir)) {
    process.stdout.write("{}\n");
    return;
  }

  const summary = buildCompactionSummary(workDir);
  const card = buildInlineStatusCard(workDir);
  const jsonlState = loadJsonlState(sessionFilePath(workDir, "log"));
  const loopState = readLoopState(workDir);
  writeLoopState(
    workDir,
    transitionLoopState(loopState, { type: "rendered", runCount: jsonlState.results.length }),
  );

  const output = {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: summary,
          metadata: {
            user_markdown: card,
          },
        },
      },
    ],
  };

  process.stdout.write(JSON.stringify(output) + "\n");
}

void main().catch(() => {
  process.stdout.write("{}\n");
});
