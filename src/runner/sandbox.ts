import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { resolveContainedPath } from "../git/diff.js";
import type { Mutant, MutantRunResult, MutantStatus, MutationReport } from "../types.js";

const HEAVY_DEPENDENCY_DIRS = new Set(["node_modules", ".venv", "venv", "target"]);
const DEFAULT_BASELINE_TIMEOUT_MS = 60_000;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 86_400_000;
// Directories inside node_modules that are rebuilt per sandbox instead of linked, so that
// package-manager writes (pnpm's pre-run install, state files, relinks) stay in the sandbox.
const MAX_MIRROR_DEPTH = 4;
const SKIP_COPY_DIRS = new Set([".git", ".next", ".nuxt", "coverage", ".superpowers"]);

export interface RunMutationSuiteOptions {
  repoDir: string;
  mutants: Mutant[];
  testCmd: string;
  range?: string;
  concurrency?: number;
  maxMutants?: number;
  timeoutMs?: number;
}

function killTreeSync(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
      // ignore
    }
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  }
}

function execShellCommand(
  cmd: string,
  cwd: string,
  timeoutMs: number
): Promise<{ exitCode: number; timedOut: boolean; durationMs: number }> {
  const started = Date.now();
  return new Promise((resolveRun) => {
    const child = spawn(cmd, {
      cwd,
      shell: true,
      stdio: "ignore",
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killFallbackTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killFallbackTimer) clearTimeout(killFallbackTimer);
      resolveRun({ exitCode: code, timedOut, durationMs: Date.now() - started });
    };

    timer = setTimeout(() => {
      timedOut = true;
      killTreeSync(child.pid);
      // Wait briefly for child exit so file handles release before sandbox cleanup
      killFallbackTimer = setTimeout(() => finish(124), 400);
    }, timeoutMs);

    child.once("error", () => finish(1));
    child.once("exit", (code) => finish(timedOut ? 124 : typeof code === "number" ? code : 1));
  });
}

interface SandboxContext {
  repoReal: string;
  sandboxDir: string;
}

function linkDirectory(target: string, dst: string): void {
  symlinkSync(target, dst, process.platform === "win32" ? "junction" : "dir");
}

/** A link target inside the repository is re-pointed at the same path in the sandbox. */
function sandboxTarget(target: string, ctx: SandboxContext): string {
  const rel = relative(ctx.repoReal, target);
  if (rel === "") return ctx.sandboxDir;
  if (!rel.startsWith("..") && !isAbsolute(rel)) return join(ctx.sandboxDir, rel);
  return target;
}

/**
 * Rebuild a node_modules directory in the sandbox. Package contents are linked, but the
 * directory structure, links and state files are the sandbox's own. Linking the whole
 * node_modules let a sandboxed pnpm install rewrite the real tree (its workspace links then
 * pointed into a sandbox that was deleted), and kept workspace links aimed at the unmutated
 * original packages.
 */
function mirrorNodeModules(srcDir: string, dstDir: string, ctx: SandboxContext, depth = 0): void {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const src = join(srcDir, entry.name);
    const dst = join(dstDir, entry.name);
    if (entry.isSymbolicLink()) {
      let target: string;
      try {
        target = realpathSync(src);
      } catch {
        continue; // dangling link: nothing to expose
      }
      const mapped = sandboxTarget(target, ctx);
      if (statSync(target).isDirectory()) {
        linkDirectory(mapped, dst);
      } else {
        try {
          symlinkSync(mapped, dst, "file");
        } catch {
          cpSync(target, dst);
        }
      }
      continue;
    }
    if (entry.isDirectory()) {
      const structural = entry.name === "node_modules" || entry.name === ".pnpm" || entry.name.startsWith("@");
      if (structural && depth < MAX_MIRROR_DEPTH) {
        mirrorNodeModules(src, dst, ctx, depth + 1);
      } else if (entry.name.startsWith(".pnpm-")) {
        cpSync(src, dst, { recursive: true }); // small pnpm state directories, written during runs
      } else {
        linkDirectory(realpathSync(src), dst);
      }
      continue;
    }
    cpSync(src, dst);
  }
}

function copyTreeLinkingDeps(srcDir: string, dstDir: string, ctx: SandboxContext, depth = 0): void {
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (depth === 0 && SKIP_COPY_DIRS.has(entry.name)) continue;
    if (entry.name === ".git") continue;

    const src = join(srcDir, entry.name);
    const dst = join(dstDir, entry.name);

    if (entry.name === "node_modules" && (entry.isDirectory() || entry.isSymbolicLink())) {
      mirrorNodeModules(realpathSync(src), dst, ctx);
      continue;
    }

    if (HEAVY_DEPENDENCY_DIRS.has(entry.name) && (entry.isDirectory() || entry.isSymbolicLink())) {
      try {
        const target = realpathSync(src);
        symlinkSync(target, dst, process.platform === "win32" ? "junction" : "dir");
        continue;
      } catch {
        // fallback to copy if symlink/junction unavailable
      }
    }

    if (entry.isDirectory() && depth < 3) {
      mkdirSync(dst, { recursive: true });
      copyTreeLinkingDeps(src, dst, ctx, depth + 1);
      continue;
    }

    cpSync(src, dst, { recursive: true });
  }
}

function createIsolatedWorkspace(repoDir: string): string {
  const sandboxDir = mkdtempSync(join(tmpdir(), "killdiff-box-"));
  try {
    copyTreeLinkingDeps(repoDir, sandboxDir, { repoReal: realpathSync(repoDir), sandboxDir }, 0);
    return sandboxDir;
  } catch (err) {
    try {
      detachLinks(sandboxDir);
      rmSync(sandboxDir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
    throw err;
  }
}

export function applyMutantToWorkspace(sandboxDir: string, mutant: Mutant): void {
  const target = resolveContainedPath(sandboxDir, mutant.filePath);
  const orig = readFileSync(target, "utf8");
  const eol = orig.includes("\r\n") ? "\r\n" : "\n";
  const lines = orig.split(/\r?\n/);
  const idx = mutant.line - 1;
  if (idx < 0 || idx >= lines.length) {
    throw new Error(`Mutant line ${mutant.line} out of bounds for ${mutant.filePath}`);
  }
  const line = lines[idx];
  const col = mutant.col;
  if (col < 0 || line.slice(col, col + mutant.original.length) !== mutant.original) {
    throw new Error(
      `Could not locate "${mutant.original}" at ${mutant.filePath}:${mutant.line}:${col + 1}`
    );
  }
  lines[idx] = line.slice(0, col) + mutant.replacement + line.slice(col + mutant.original.length);
  writeFileSync(target, lines.join(eol), "utf8");
}

/** Remove every link in the sandbox without following it, so cleanup never reaches link targets. */
function detachLinks(dir: string): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink() || lstatSync(path).isSymbolicLink()) {
      try {
        unlinkSync(path);
      } catch {
        // retried by removeDirSafe
      }
    } else if (entry.isDirectory()) {
      detachLinks(path);
    }
  }
}

async function removeDirSafe(dir: string): Promise<void> {
  for (let i = 0; i < 10; i++) {
    try {
      detachLinks(dir);
      rmSync(dir, { recursive: true, force: true });
      if (!existsSync(dir)) return;
    } catch {
      // brief retry on Windows lock release
    }
    await new Promise((r) => setTimeout(r, 80));
  }
}

export async function runMutationSuite(opts: RunMutationSuiteOptions): Promise<MutationReport> {
  const startedAt = Date.now();
  const maxMutants = opts.maxMutants ?? 25;
  const concurrency = Math.max(1, Math.min(8, opts.concurrency ?? 4));
  const selected = opts.mutants.slice(0, maxMutants);

  if (selected.length === 0) {
    return {
      range: opts.range ?? "working-tree",
      testCmd: opts.testCmd,
      baselineMs: 0,
      durationMs: Date.now() - startedAt,
      totalMutants: 0,
      killed: 0,
      survived: 0,
      timedOut: 0,
      mutationScore: 100,
      results: [],
    };
  }

  // Verify baseline tests pass BEFORE mutating
  let baselineSandbox: string | null = null;
  let baselineMs = 0;
  try {
    baselineSandbox = createIsolatedWorkspace(opts.repoDir);
    const baselineTimeout = opts.timeoutMs ?? DEFAULT_BASELINE_TIMEOUT_MS;
    const baseRun = await execShellCommand(opts.testCmd, baselineSandbox, baselineTimeout);
    baselineMs = baseRun.durationMs;
    if (baseRun.timedOut) {
      throw new Error(
        `Baseline test command timed out after ${baselineTimeout} ms: "${opts.testCmd}". Raise the limit with --timeout <ms> for slow suites.`
      );
    }
    if (baseRun.exitCode !== 0) {
      throw new Error(
        `Baseline test command failed (exit ${baseRun.exitCode}): "${opts.testCmd}". Fix baseline tests before running killdiff.`
      );
    }
  } finally {
    if (baselineSandbox) {
      await removeDirSafe(baselineSandbox);
    }
  }

  const perMutantTimeout = opts.timeoutMs ?? Math.max(5_000, Math.round(baselineMs * 2.5));
  const results: MutantRunResult[] = new Array(selected.length);
  let cursor = 0;
  let aborted = false;

  const worker = async (): Promise<void> => {
    while (!aborted) {
      const idx = cursor++;
      if (idx >= selected.length) return;
      const mutant = selected[idx];
      let sandbox: string | null = null;
      try {
        sandbox = createIsolatedWorkspace(opts.repoDir);
        applyMutantToWorkspace(sandbox, mutant);
        const run = await execShellCommand(opts.testCmd, sandbox, perMutantTimeout);
        const status: MutantStatus = run.timedOut
          ? "TIMEOUT"
          : run.exitCode !== 0
            ? "KILLED"
            : "SURVIVED";
        results[idx] = { mutant, status, durationMs: run.durationMs };
      } catch (err) {
        aborted = true;
        throw err;
      } finally {
        if (sandbox) {
          await removeDirSafe(sandbox);
        }
      }
    }
  };

  const settled = await Promise.allSettled(
    Array.from({ length: Math.min(concurrency, selected.length) }, () => worker())
  );
  const firstRejection = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
  if (firstRejection) {
    throw firstRejection.reason;
  }

  const timedOut = results.filter((r) => r.status === "TIMEOUT").length;
  const killed = results.filter((r) => r.status === "KILLED" || r.status === "TIMEOUT").length;
  const survived = results.filter((r) => r.status === "SURVIVED").length;
  const score = selected.length > 0 ? Math.round((killed / selected.length) * 1000) / 10 : 100;

  return {
    range: opts.range ?? "working-tree",
    testCmd: opts.testCmd,
    baselineMs,
    durationMs: Date.now() - startedAt,
    totalMutants: selected.length,
    killed,
    survived,
    timedOut,
    mutationScore: score,
    results,
  };
}
