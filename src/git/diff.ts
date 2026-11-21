import { execFileSync } from "node:child_process";
import type { FileDiffHunk } from "../types.js";

const SUPPORTED_SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|go|rs)$/i;
const TEST_FILE_RE =
  /(?:^|\/)(?:tests?|__tests__|spec|specs)\/|(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:^|\/)test_[^/]+\.py$|_test\.py$|_test\.go$/i;

export function isTestOrNonSourceFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  if (!SUPPORTED_SOURCE_EXT_RE.test(normalized)) return true;
  if (normalized.endsWith(".d.ts")) return true;
  if (TEST_FILE_RE.test(normalized)) return true;
  return false;
}

export function parseUnifiedZeroDiff(rawDiff: string): FileDiffHunk[] {
  const hunksByFile = new Map<string, Set<number>>();
  let currentFile: string | null = null;

  for (const line of rawDiff.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      const candidate = line.slice(6).trim();
      currentFile = isTestOrNonSourceFile(candidate) ? null : candidate;
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      currentFile = null;
      continue;
    }
    if (!currentFile) continue;

    const hunkMatch = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunkMatch) {
      const startLine = Number(hunkMatch[1]);
      const count = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
      if (count <= 0) continue;
      let set = hunksByFile.get(currentFile);
      if (!set) {
        set = new Set<number>();
        hunksByFile.set(currentFile, set);
      }
      for (let i = 0; i < count; i++) {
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
  const args = ["diff", "--unified=0", "--no-color", "--no-ext-diff"];
  if (range && range.trim()) {
    args.push(range.trim());
  }
  const raw = execFileSync("git", args, {
    cwd: repoDir,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return parseUnifiedZeroDiff(raw);
}
