import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { AUTO_DIR } from "./paths.ts";
import type { ExperimentStatus, VcsKind } from "./types.ts";

const execFileAsync = promisify(execFile);

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function execCmd(
  bin: string,
  args: string[],
  cwd: string,
  timeout = 10_000,
): Promise<ExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd,
      timeout,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { code: 0, stdout: stdout ?? "", stderr: stderr ?? "" };
  } catch (err: unknown) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? e.message ?? "",
    };
  }
}

export function detectVcs(workDir: string): VcsKind {
  let dir = path.resolve(workDir);
  while (true) {
    if (fs.existsSync(path.join(dir, ".jj"))) return "jj";
    if (fs.existsSync(path.join(dir, ".git"))) return "git";
    const parent = path.dirname(dir);
    if (parent === dir) return "none";
    dir = parent;
  }
}

const LEGACY_SESSION_FILES = new Set([
  "autoresearch.jsonl",
  "autoresearch.md",
  "autoresearch.ideas.md",
  "autoresearch.checks.sh",
  "autoresearch.sh",
  "autoresearch.config.json",
  "autoresearch.hooks",
]);

export function isSessionPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  if (
    normalized === AUTO_DIR ||
    normalized.startsWith(`${AUTO_DIR}/`) ||
    normalized.includes(`/${AUTO_DIR}/`) ||
    normalized === "autoresearch.hooks" ||
    normalized.startsWith("autoresearch.hooks/") ||
    normalized.includes("/autoresearch.hooks/")
  ) {
    return true;
  }
  return LEGACY_SESSION_FILES.has(path.basename(normalized));
}

const GIT_EXCLUDES = [
  `:(exclude,glob)**/${AUTO_DIR}`,
  `:(exclude,glob)**/${AUTO_DIR}/**`,
  `:(exclude,glob)**/autoresearch.jsonl`,
  `:(exclude,glob)**/autoresearch.md`,
  `:(exclude,glob)**/autoresearch.ideas.md`,
  `:(exclude,glob)**/autoresearch.checks.sh`,
  `:(exclude,glob)**/autoresearch.sh`,
  `:(exclude,glob)**/autoresearch.config.json`,
  `:(exclude,glob)**/autoresearch.hooks`,
  `:(exclude,glob)**/autoresearch.hooks/**`,
];

export async function getShortCommit(workDir: string, vcs = detectVcs(workDir)): Promise<string> {
  if (vcs === "jj") {
    const res = await execCmd(
      "jj",
      ["--no-pager", "log", "-r", "@-", "--no-graph", "-T", "commit_id.short(7)"],
      workDir,
      5000,
    );
    const sha = res.stdout.trim().slice(0, 7);
    if (res.code === 0 && sha && !/^0+$/.test(sha)) return sha;
    const cur = await execCmd(
      "jj",
      ["--no-pager", "log", "-r", "@", "--no-graph", "-T", "commit_id.short(7)"],
      workDir,
      5000,
    );
    return cur.code === 0 ? cur.stdout.trim().slice(0, 7) : "";
  }
  if (vcs === "git") {
    const res = await execCmd("git", ["rev-parse", "--short=7", "HEAD"], workDir, 5000);
    return res.code === 0 ? res.stdout.trim().slice(0, 7) : "";
  }
  return "";
}

export interface VcsCommitOutcome {
  vcs: VcsKind;
  committed: boolean;
  commitSha: string;
  summary: string;
}

export async function commitKeepChanges(
  workDir: string,
  description: string,
  resultData: Record<string, unknown>,
  vcs = detectVcs(workDir),
): Promise<VcsCommitOutcome> {
  const commitMsg = `${description}\n\nResult: ${JSON.stringify(resultData)}`;

  if (vcs === "none") {
    return { vcs, committed: true, commitSha: "", summary: "" };
  }

  if (vcs === "jj") {
    const diffRes = await execCmd("jj", ["--no-pager", "diff", "--name-only"], workDir);
    if (diffRes.code !== 0) {
      const errOut = (diffRes.stdout + diffRes.stderr).trim();
      return {
        vcs,
        committed: false,
        commitSha: await getShortCommit(workDir, "jj"),
        summary: `\n⚠️ JJ diff failed (exit ${diffRes.code}): ${errOut.slice(0, 200)}`,
      };
    }
    const codeFiles = diffRes.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !isSessionPath(s));

    if (codeFiles.length === 0) {
      const sha = await getShortCommit(workDir, "jj");
      return { vcs, committed: true, commitSha: sha, summary: "\n📝 JJ: nothing to commit (code tree clean)" };
    }

    const commitRes = await execCmd(
      "jj",
      ["--no-pager", "commit", "-m", commitMsg, ...codeFiles],
      workDir,
    );
    if (commitRes.code !== 0) {
      const errOut = (commitRes.stdout + commitRes.stderr).trim();
      return {
        vcs,
        committed: false,
        commitSha: await getShortCommit(workDir, "jj"),
        summary: `\n⚠️ JJ commit failed (exit ${commitRes.code}): ${errOut.slice(0, 200)}`,
      };
    }

    const shaRes = await execCmd(
      "jj",
      ["--no-pager", "log", "-r", "@-", "--no-graph", "-T", "commit_id.short(7)"],
      workDir,
      5000,
    );
    const newSha = shaRes.code === 0 ? shaRes.stdout.trim().slice(0, 7) : "";
    return {
      vcs,
      committed: true,
      commitSha: newSha,
      summary: `\n📝 JJ: committed ${newSha || "@-"} (${codeFiles.length} file${codeFiles.length === 1 ? "" : "s"})`,
    };
  }

  // Git path: unstage any previously staged session files first so they never enter a code commit
  await execCmd("git", ["reset", "-q", "HEAD", "--", AUTO_DIR], workDir);
  const addRes = await execCmd("git", ["add", "-A", "--", ".", ...GIT_EXCLUDES], workDir);
  if (addRes.code !== 0) {
    const errOut = (addRes.stdout + addRes.stderr).trim();
    return {
      vcs,
      committed: false,
      commitSha: await getShortCommit(workDir, "git"),
      summary: `\n⚠️ Git add failed (exit ${addRes.code}): ${errOut.slice(0, 200)}`,
    };
  }
  const diffRes = await execCmd("git", ["diff", "--cached", "--quiet"], workDir);
  if (diffRes.code === 0) {
    return {
      vcs,
      committed: true,
      commitSha: await getShortCommit(workDir, "git"),
      summary: "\n📝 Git: nothing to commit (code tree clean)",
    };
  }
  const commitRes = await execCmd("git", ["commit", "-m", commitMsg], workDir);
  if (commitRes.code !== 0) {
    const errOut = (commitRes.stdout + commitRes.stderr).trim();
    return {
      vcs,
      committed: false,
      commitSha: await getShortCommit(workDir, "git"),
      summary: `\n⚠️ Git commit failed (exit ${commitRes.code}): ${errOut.slice(0, 200)}`,
    };
  }
  const firstLine = (commitRes.stdout + commitRes.stderr).trim().split("\n")[0] ?? "";
  const newSha = await getShortCommit(workDir, "git");
  return {
    vcs,
    committed: true,
    commitSha: newSha,
    summary: `\n📝 Git: committed — ${firstLine}`,
  };
}

export async function revertCodeChanges(
  workDir: string,
  status: ExperimentStatus,
  vcs = detectVcs(workDir),
): Promise<string> {
  if (vcs === "none") return "";

  if (vcs === "jj") {
    const diffRes = await execCmd("jj", ["--no-pager", "diff", "--name-only"], workDir);
    if (diffRes.code !== 0) {
      const errOut = (diffRes.stdout + diffRes.stderr).trim();
      return `\n⚠️ JJ diff failed during revert (exit ${diffRes.code}): ${errOut.slice(0, 200)}`;
    }
    const codeFiles = diffRes.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !isSessionPath(s));

    if (codeFiles.length === 0) {
      return `\n📝 JJ: code tree clean (${status}) — .auto/ preserved`;
    }
    const restoreRes = await execCmd(
      "jj",
      ["--no-pager", "restore", "--from", "@-", ...codeFiles],
      workDir,
    );
    if (restoreRes.code !== 0) {
      const errOut = (restoreRes.stdout + restoreRes.stderr).trim();
      return `\n⚠️ JJ restore failed: ${errOut.slice(0, 200)}`;
    }
    return `\n📝 JJ: restored ${codeFiles.length} file${codeFiles.length === 1 ? "" : "s"} (${status}) — .auto/ preserved`;
  }

  // Git path: handle unborn HEAD (brand-new repo with zero commits) cleanly
  const hasHead = (await execCmd("git", ["rev-parse", "--verify", "HEAD"], workDir, 5000)).code === 0;
  if (hasHead) {
    await execCmd("git", ["reset", "-q", "HEAD", "--", ".", ...GIT_EXCLUDES], workDir);
    const checkoutRes = await execCmd("git", ["checkout", "--", ".", ...GIT_EXCLUDES], workDir);
    if (checkoutRes.code !== 0) {
      const errOut = (checkoutRes.stdout + checkoutRes.stderr).trim();
      await execCmd(
        "git",
        [
          "clean",
          "-fd",
          "-e",
          AUTO_DIR,
          "-e",
          `**/${AUTO_DIR}/**`,
          "-e",
          "autoresearch.jsonl",
          "-e",
          "autoresearch.md",
          "-e",
          "autoresearch.ideas.md",
          "-e",
          "autoresearch.checks.sh",
          "-e",
          "autoresearch.sh",
          "-e",
          "autoresearch.config.json",
          "-e",
          "autoresearch.hooks",
          "-e",
          "**/autoresearch.hooks/**",
        ],
        workDir,
      );
      return `\n⚠️ Git revert warning: ${errOut.slice(0, 200)}`;
    }
  } else {
    await execCmd("git", ["rm", "-rf", "--cached", "--quiet", "--ignore-unmatch", "--", ".", ...GIT_EXCLUDES], workDir);
  }
  await execCmd(
    "git",
    [
      "clean",
      "-fd",
      "-e",
      AUTO_DIR,
      "-e",
      `**/${AUTO_DIR}/**`,
      "-e",
      "autoresearch.jsonl",
      "-e",
      "autoresearch.md",
      "-e",
      "autoresearch.ideas.md",
      "-e",
      "autoresearch.checks.sh",
      "-e",
      "autoresearch.sh",
      "-e",
      "autoresearch.config.json",
      "-e",
      "autoresearch.hooks",
      "-e",
      "**/autoresearch.hooks/**",
    ],
    workDir,
  );
  return `\n📝 Git: reverted code changes (${status}) — .auto/ preserved`;
}

export async function commitSessionFiles(
  workDir: string,
  runNumber: number,
  status: ExperimentStatus,
  description: string,
  vcs = detectVcs(workDir),
): Promise<string> {
  if (vcs === "none") return "";

  const sessionPaths: string[] = [];
  if (fs.existsSync(path.join(workDir, AUTO_DIR))) sessionPaths.push(AUTO_DIR);
  try {
    for (const entry of fs.readdirSync(workDir)) {
      if (entry.startsWith("autoresearch.")) sessionPaths.push(entry);
    }
  } catch {
    // ignore
  }
  if (sessionPaths.length === 0) return "";

  const autoMsg = `chore(autoresearch): #${runNumber} ${status} — ${description}`;

  if (vcs === "jj") {
    const diffRes = await execCmd(
      "jj",
      ["--no-pager", "diff", "--name-only", ...sessionPaths],
      workDir,
    );
    if (diffRes.code !== 0) {
      const errOut = (diffRes.stdout + diffRes.stderr).trim();
      return `\n⚠️ JJ (.auto) diff failed (exit ${diffRes.code}): ${errOut.slice(0, 200)}`;
    }
    const changed = diffRes.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (changed.length === 0) return "";

    const commitRes = await execCmd(
      "jj",
      ["--no-pager", "commit", "-m", autoMsg, ...changed],
      workDir,
    );
    if (commitRes.code !== 0) {
      const errOut = (commitRes.stdout + commitRes.stderr).trim();
      return `\n⚠️ JJ (.auto) commit failed: ${errOut.slice(0, 200)}`;
    }
    return `\n📝 JJ (.auto): committed learnings (#${runNumber})`;
  }

  // Git path
  const addRes = await execCmd("git", ["add", "-A", "--", ...sessionPaths], workDir);
  if (addRes.code !== 0) return "";
  const diffRes = await execCmd(
    "git",
    ["diff", "--cached", "--quiet", "--", ...sessionPaths],
    workDir,
  );
  if (diffRes.code === 0) return "";

  const commitRes = await execCmd(
    "git",
    ["commit", "-m", autoMsg, "--", ...sessionPaths],
    workDir,
  );
  if (commitRes.code !== 0) {
    const errOut = (commitRes.stdout + commitRes.stderr).trim();
    return `\n⚠️ Git (.auto) commit failed (exit ${commitRes.code}): ${errOut.slice(0, 200)}`;
  }
  const firstLine = (commitRes.stdout + commitRes.stderr).trim().split("\n")[0] ?? "";
  return `\n📝 Git (.auto): committed learnings — ${firstLine}`;
}
