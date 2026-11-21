import { execFileSync } from "node:child_process";
import { isAbsolute, relative, resolve } from "node:path";
import type { FileDiffHunk } from "../types.js";

const SUPPORTED_SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|go|rs)$/i;
const DECLARATION_FILE_RE = /\.d\.[cm]?ts$/i;
const TEST_FILE_RE =
  /(?:^|\/)(?:tests?|__tests__|spec|specs)\/|(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:^|\/)test_[^/]+\.py$|_test\.py$|_test\.go$/i;

export function isSafeRelativeDiffPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return false;
  if (normalized.includes("\0")) return false;
  const parts = normalized.split("/");
  if (parts.some((p) => p === "..")) return false;
  return true;
}

export function resolveContainedPath(rootDir: string, relPath: string): string {
  if (!isSafeRelativeDiffPath(relPath)) {
    throw new Error(`Refusing unsafe diff file path outside workspace: "${relPath}"`);
  }
  const absRoot = resolve(rootDir);
  const absTarget = resolve(absRoot, relPath);
  const rel = relative(absRoot, absTarget);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Refusing path escaping workspace root: "${relPath}"`);
  }
  return absTarget;
}

export function validateGitRange(range: string): string {
  const trimmed = range.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("-")) {
    throw new Error(`Invalid git range "${trimmed}": range cannot start with "-"`);
  }
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`Invalid git range "${trimmed}": range cannot contain whitespace or control characters`);
  }
  return trimmed;
}

export function isTestOrNonSourceFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  if (!isSafeRelativeDiffPath(normalized)) return true;
  if (!SUPPORTED_SOURCE_EXT_RE.test(normalized)) return true;
  if (DECLARATION_FILE_RE.test(normalized)) return true;
  if (TEST_FILE_RE.test(normalized)) return true;
  return false;
}

export function parseUnifiedZeroDiff(rawDiff: string): FileDiffHunk[] {
  const hunksByFile = new Map<string, Set<number>>();
  let currentFile: string | null = null;
  let remainingOld = 0;
  let remainingNew = 0;

  for (const line of rawDiff.split(/\r?\n/)) {
    // Inside a hunk body: consume +/- lines according to hunk header counts so added
    // lines like `++ b/foo` (`+++ b/foo` in diff) can never hijack `currentFile`.
    if (remainingOld > 0 || remainingNew > 0) {
      if (line.startsWith("+") && remainingNew > 0) {
        remainingNew--;
        continue;
      }
      if (line.startsWith("-") && remainingOld > 0) {
        remainingOld--;
        continue;
      }
      if (line.startsWith("\\")) {
        // `\ No newline at end of file`
        continue;
      }
      if (line.startsWith(" ") && remainingOld > 0 && remainingNew > 0) {
        remainingOld--;
        remainingNew--;
        continue;
      }
      // Header or unexpected boundary resets remaining counts
      remainingOld = 0;
      remainingNew = 0;
    }

    if (line.startsWith("diff --git ")) {
      currentFile = null;
      remainingOld = 0;
      remainingNew = 0;
      continue;
    }
    if (line.startsWith("+++ b/")) {
      const candidate = line.slice(6).trim();
      currentFile = isTestOrNonSourceFile(candidate) ? null : candidate;
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      currentFile = null;
      continue;
    }

    const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunkMatch) {
      const oldCount = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
      const startLine = Number(hunkMatch[3]);
      const newCount = hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]);
      remainingOld = oldCount;
      remainingNew = newCount;

      if (!currentFile || newCount <= 0) continue;
      let set = hunksByFile.get(currentFile);
      if (!set) {
        set = new Set<number>();
        hunksByFile.set(currentFile, set);
      }
      for (let i = 0; i < newCount; i++) {
        set.add(startLine + i);
      }
    }
  }

  return Array.from(hunksByFile.entries()).map(([filePath, changedLines]) => ({
    filePath,
    changedLines,
  }));
}

export function getGitDiffHunks(repoDir: string, range?: string): FileDiffHunk[] {
  const args = ["-c", "core.quotePath=false", "diff", "--unified=0", "--no-color", "--no-ext-diff", "--relative"];
  if (range !== undefined) {
    const validated = validateGitRange(range);
    if (validated) {
      args.push(validated);
    }
  }
  const raw = execFileSync("git", args, {
    cwd: repoDir,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return parseUnifiedZeroDiff(raw);
}
