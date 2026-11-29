import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { copyFile, cp, lstat, mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { resolveContainedPath } from "../git/diff.js";
import type { Mutant, MutantRunResult, MutantStatus, MutationReport } from "../types.js";

const HEAVY_DEPENDENCY_DIRS = new Set(["node_modules", ".venv", "venv"]);
const DEFAULT_BASELINE_TIMEOUT_MS = 60_000;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 86_400_000;
const SKIP_COPY_DIRS = new Set([".git", ".next", ".nuxt", "coverage", ".superpowers"]);
// A `target` directory next to one of these is build output. Sharing it would leave binaries
// built from a mutant in the real project, so each sandbox builds its own.
const BUILD_MANIFESTS = ["Cargo.toml", "pom.xml"];
// Tool caches inside node_modules that a pnpm sandbox starts empty.
const CACHE_DIRS = new Set([".cache", ".vite", ".vite-temp", ".vitest", ".tmp"]);
const FS_BATCH = 32;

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

/**
 * Environment for a sandbox run. pnpm would otherwise install into the sandbox before running a
 * script. Cargo can be pointed at a shared target directory by the environment or by a config
 * file, so its target directory is always set inside the sandbox.
 */
function sandboxEnv(sandboxDir: string, pnpm: boolean): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (pnpm) {
    // pnpm 10 reads the npm_config_ form, newer releases the pnpm_config_ form.
    env.npm_config_verify_deps_before_run = "false";
    env.pnpm_config_verify_deps_before_run = "false";
  }
  for (const key of Object.keys(env)) {
    if (/^CARGO_(BUILD_)?TARGET_DIR$/i.test(key)) delete env[key];
  }
  env.CARGO_TARGET_DIR = join(sandboxDir, "target");
  return env;
}

function execShellCommand(
  cmd: string,
  cwd: string,
  timeoutMs: number,
  pnpm: boolean
): Promise<{ exitCode: number; timedOut: boolean; durationMs: number }> {
  const env = sandboxEnv(cwd, pnpm);
  const started = Date.now();
  return new Promise((resolveRun) => {
    const child = spawn(cmd, {
      cwd,
      env,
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
  pnpm: boolean;
}

async function inBatches<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += FS_BATCH) {
    const settled = await Promise.allSettled(items.slice(i, i + FS_BATCH).map(run));
    const failed = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;
  }
}

async function linkDirectory(target: string, dst: string): Promise<void> {
  await symlink(target, dst, process.platform === "win32" ? "junction" : "dir");
}

/** pnpm projects (including a subdirectory of a pnpm workspace) need a sandbox-owned node_modules. */
function usesPnpm(repoReal: string): boolean {
  if (existsSync(join(repoReal, "node_modules", ".pnpm")) || existsSync(join(repoReal, "node_modules", ".modules.yaml"))) {
    return true;
  }
  for (let dir = repoReal; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "pnpm-lock.yaml")) || existsSync(join(dir, "pnpm-workspace.yaml"))) return true;
    if (dirname(dir) === dir) return false;
  }
}

/**
 * Rust and Maven sandboxes build from scratch. Running several at once slows each build far past
 * the solo baseline, which would report false timeouts, so their mutants run one at a time.
 */
function buildsFromScratch(repoReal: string, testCmd: string): boolean {
  return BUILD_MANIFESTS.some((m) => existsSync(join(repoReal, m))) || /\b(cargo|mvnw?)\b/.test(testCmd);
}

/** A link target inside the repository is re-pointed at the same path in the sandbox. */
function sandboxTarget(target: string, ctx: SandboxContext): string {
  const rel = relative(ctx.repoReal, target);
  if (rel === "") return ctx.sandboxDir;
  if (!rel.startsWith("..") && !isAbsolute(rel)) return join(ctx.sandboxDir, rel);
  return target;
}

/**
 * Rebuild a pnpm node_modules directory in the sandbox. Package contents are linked, but the
 * directory structure, links and state files are the sandbox's own. Linking the whole
 * node_modules let a sandboxed pnpm install rewrite the real tree: its workspace links then
 * pointed into a sandbox that was deleted. Inside the `.pnpm` store each package entry is one
 * link; only the store's hoisted `node_modules` is rebuilt.
 */
async function mirrorNodeModules(srcDir: string, dstDir: string, ctx: SandboxContext, inStore = false): Promise<void> {
  await mkdir(dstDir, { recursive: true });
  await inBatches(await readdir(srcDir, { withFileTypes: true }), async (entry) => {
    const src = join(srcDir, entry.name);
    const dst = join(dstDir, entry.name);
    if (entry.isSymbolicLink()) {
      let target: string;
      let isDirectory: boolean;
      try {
        target = await realpath(src);
        isDirectory = (await stat(target)).isDirectory();
      } catch {
        return; // dangling link: nothing to expose
      }
      const mapped = sandboxTarget(target, ctx);
      if (isDirectory) {
        await linkDirectory(mapped, dst);
      } else {
        try {
          await symlink(mapped, dst, "file");
        } catch {
          await copyFile(target, dst);
        }
      }
      return;
    }
    if (!entry.isDirectory()) {
      await copyFile(src, dst);
    } else if (entry.name === "node_modules") {
      await mirrorNodeModules(src, dst, ctx);
    } else if (inStore) {
      await linkDirectory(await realpath(src), dst);
    } else if (entry.name === ".pnpm") {
      await mirrorNodeModules(src, dst, ctx, true);
    } else if (entry.name.startsWith("@")) {
      await mirrorNodeModules(src, dst, ctx);
    } else if (CACHE_DIRS.has(entry.name)) {
      await mkdir(dst, { recursive: true });
    } else if (entry.name === ".bin" || entry.name.startsWith(".")) {
      // Shims and tool state: private copies. Relative links keep pointing inside the sandbox.
      await cp(src, dst, { recursive: true, verbatimSymlinks: true });
    } else {
      await linkDirectory(await realpath(src), dst);
    }
  });
}

async function copyTreeLinkingDeps(srcDir: string, dstDir: string, ctx: SandboxContext, depth = 0): Promise<void> {
  for (const entry of await readdir(srcDir, { withFileTypes: true })) {
    if (depth === 0 && SKIP_COPY_DIRS.has(entry.name)) continue;
    if (entry.name === ".git") continue;

    const src = join(srcDir, entry.name);
    const dst = join(dstDir, entry.name);
    const dirLike = entry.isDirectory() || entry.isSymbolicLink();

    if (entry.name === "target" && dirLike && BUILD_MANIFESTS.some((m) => existsSync(join(srcDir, m)))) continue;

    if (ctx.pnpm && entry.name === "node_modules" && dirLike) {
      await mirrorNodeModules(await realpath(src), dst, ctx);
      continue;
    }

    if (HEAVY_DEPENDENCY_DIRS.has(entry.name) && dirLike) {
      try {
        await linkDirectory(await realpath(src), dst);
        continue;
      } catch {
        // fallback to copy if symlink/junction unavailable
      }
    }

    if (entry.isDirectory() && depth < 3) {
      await mkdir(dst, { recursive: true });
      await copyTreeLinkingDeps(src, dst, ctx, depth + 1);
      continue;
    }

    await cp(src, dst, { recursive: true });
  }
}

/**
 * Build one sandbox. All file work is asynchronous so that building one sandbox never delays
 * another worker's process exit or timeout.
 */
export async function createIsolatedWorkspace(repoDir: string): Promise<string> {
  const sandboxDir = await mkdtemp(join(tmpdir(), "killdiff-box-"));
  try {
    const repoReal = await realpath(repoDir);
    await copyTreeLinkingDeps(repoDir, sandboxDir, { repoReal, sandboxDir, pnpm: usesPnpm(repoReal) });
    return sandboxDir;
  } catch (err) {
    await removeDirSafe(sandboxDir);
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
async function detachLinks(dir: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  await inBatches(entries, async (entry) => {
    const path = join(dir, entry.name);
    try {
      if (entry.isSymbolicLink() || (await lstat(path)).isSymbolicLink()) await unlink(path);
      else if (entry.isDirectory()) await detachLinks(path);
    } catch {
      // retried by removeDirSafe
    }
  });
}

export async function removeDirSafe(dir: string): Promise<void> {
  for (let i = 0; i < 10; i++) {
    try {
      await detachLinks(dir);
      await rm(dir, { recursive: true, force: true });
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

  const repoReal = await realpath(opts.repoDir);
  const pnpm = usesPnpm(repoReal);
  const workers = buildsFromScratch(repoReal, opts.testCmd) ? 1 : concurrency;

  // Verify baseline tests pass BEFORE mutating
  let baselineSandbox: string | null = null;
  let baselineMs = 0;
  try {
    baselineSandbox = await createIsolatedWorkspace(opts.repoDir);
    const baselineTimeout = opts.timeoutMs ?? DEFAULT_BASELINE_TIMEOUT_MS;
    const baseRun = await execShellCommand(opts.testCmd, baselineSandbox, baselineTimeout, pnpm);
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
        sandbox = await createIsolatedWorkspace(opts.repoDir);
        applyMutantToWorkspace(sandbox, mutant);
        const run = await execShellCommand(opts.testCmd, sandbox, perMutantTimeout, pnpm);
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
    Array.from({ length: Math.min(workers, selected.length) }, () => worker())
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
