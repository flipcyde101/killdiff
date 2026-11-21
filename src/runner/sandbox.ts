import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Mutant, MutantRunResult, MutantStatus, MutationReport } from "../types.js";

const HEAVY_DEPENDENCY_DIRS = new Set(["node_modules", ".venv", "venv", "target"]);
const SKIP_COPY_DIRS = new Set([".git", "dist", "build", ".next", ".nuxt", "coverage", ".superpowers", "work"]);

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
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun({ exitCode: code, timedOut, durationMs: Date.now() - started });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTreeSync(child.pid);
      finish(124);
    }, timeoutMs);

    child.once("error", () => finish(1));
    child.once("exit", (code) => finish(typeof code === "number" ? code : 1));
  });
}

function createIsolatedWorkspace(repoDir: string): string {
  const sandboxDir = mkdtempSync(join(tmpdir(), "killdiff-box-"));
  for (const entry of readdirSync(repoDir, { withFileTypes: true })) {
    if (SKIP_COPY_DIRS.has(entry.name)) continue;
    const src = join(repoDir, entry.name);
    const dst = join(sandboxDir, entry.name);
    if (entry.isDirectory() && HEAVY_DEPENDENCY_DIRS.has(entry.name)) {
      try {
        symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
        continue;
      } catch {
        // fallback to copy if symlink/junction unavailable
      }
    }
    cpSync(src, dst, { recursive: true });
  }
  return sandboxDir;
}

function applyMutantToWorkspace(sandboxDir: string, mutant: Mutant): void {
  const target = resolve(sandboxDir, mutant.filePath);
  const orig = readFileSync(target, "utf8");
  const eol = orig.includes("\r\n") ? "\r\n" : "\n";
  const lines = orig.split(/\r?\n/);
  const idx = mutant.line - 1;
  if (idx < 0 || idx >= lines.length) {
    throw new Error(`Mutant line ${mutant.line} out of bounds for ${mutant.filePath}`);
  }
  const line = lines[idx];
  const pos = line.indexOf(mutant.original);
  if (pos === -1) {
    throw new Error(`Could not locate "${mutant.original}" on line ${mutant.line} of ${mutant.filePath}`);
  }
  lines[idx] = line.slice(0, pos) + mutant.replacement + line.slice(pos + mutant.original.length);
  writeFileSync(target, lines.join(eol), "utf8");
}

async function removeDirSafe(dir: string): Promise<void> {
  for (let i = 0; i < 8; i++) {
    try {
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

  // Review Focus #4: Verify baseline tests pass BEFORE mutating
  const baselineSandbox = createIsolatedWorkspace(opts.repoDir);
  let baselineMs = 0;
  try {
    const baseRun = await execShellCommand(opts.testCmd, baselineSandbox, opts.timeoutMs ?? 60_000);
    baselineMs = baseRun.durationMs;
    if (baseRun.timedOut || baseRun.exitCode !== 0) {
      throw new Error(
        `Baseline test command failed (exit ${baseRun.exitCode}${baseRun.timedOut ? ", timed out" : ""}): "${opts.testCmd}". Fix baseline tests before running killdiff.`
      );
    }
  } finally {
    await removeDirSafe(baselineSandbox);
  }

  const perMutantTimeout = opts.timeoutMs ?? Math.max(5_000, Math.round(baselineMs * 2.5));
  const results: MutantRunResult[] = new Array(selected.length);
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const idx = cursor++;
      if (idx >= selected.length) return;
      const mutant = selected[idx];
      const sandbox = createIsolatedWorkspace(opts.repoDir);
      try {
        applyMutantToWorkspace(sandbox, mutant);
        const run = await execShellCommand(opts.testCmd, sandbox, perMutantTimeout);
        const status: MutantStatus = run.timedOut
          ? "TIMEOUT"
          : run.exitCode !== 0
            ? "KILLED"
            : "SURVIVED";
        results[idx] = { mutant, status, durationMs: run.durationMs };
      } finally {
        await removeDirSafe(sandbox);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, () => worker()));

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
