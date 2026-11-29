import { describe, it, expect } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

describe("built dist/cli.js --demo end-to-end", () => {
  it("does not pass a score threshold when a diff has no supported mutants", () => {
    const repo = mkdtempSync(join(tmpdir(), "kd-empty-score-"));
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
      writeFileSync(join(repo, "README.md"), "before\n");
      execFileSync("git", ["add", "README.md"], { cwd: repo });
      execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "fixture"], { cwd: repo, stdio: "ignore" });
      writeFileSync(join(repo, "README.md"), "after\n");
      const cliPath = resolve(process.cwd(), "dist", "cli.js");
      const run = spawnSync(process.execPath, [cliPath, "HEAD", "--cmd", "node --version", "--json", "--fail-under", "80"], { cwd: repo, encoding: "utf8" });
      expect(run.status).toBe(1);
      expect(JSON.parse(run.stdout).mutationScore).toBeNull();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("does not pass a threshold when the only mutant times out", () => {
    const repo = mkdtempSync(join(tmpdir(), "kd-timeout-score-"));
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
      writeFileSync(join(repo, "loop.mjs"), "export function step(flag) {\n  if (flag === false) return 1;\n  while (true) {}\n}\n");
      writeFileSync(join(repo, "test.mjs"), "import { step } from './loop.mjs';\nstep(true);\n");
      execFileSync("git", ["add", "loop.mjs", "test.mjs"], { cwd: repo });
      execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "fixture"], { cwd: repo, stdio: "ignore" });
      writeFileSync(join(repo, "loop.mjs"), "export function step(flag) {\n  if (flag === true) return 1;\n  while (true) {}\n}\n");
      const cliPath = resolve(process.cwd(), "dist", "cli.js");
      const testCmd = `"${process.execPath}" test.mjs`;
      const run = spawnSync(process.execPath, [cliPath, "HEAD", "--cmd", testCmd, "--max", "1", "--json", "--fail-under", "80"], { cwd: repo, encoding: "utf8", timeout: 20_000 });
      expect(run.status).toBe(1);
      const report = JSON.parse(run.stdout);
      expect(report).toMatchObject({ totalMutants: 1, killed: 0, timedOut: 1, mutationScore: null });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 25_000);

  it("runs --demo on a real temp git repo with hollow AI tests and catches surviving mutants", () => {
    const cliPath = resolve(process.cwd(), "dist", "cli.js");
    const stdout = execFileSync(process.execPath, [cliPath, "--demo", "--json"], { encoding: "utf8" });
    const parsed = JSON.parse(stdout);
    expect(parsed.totalMutants).toBeGreaterThanOrEqual(4);
    expect(parsed.survived).toBeGreaterThanOrEqual(2);
    expect(parsed.mutationScore).toBeLessThan(80);
    const thresholdRun = spawnSync(process.execPath, [cliPath, "--demo", "--json", "--fail-under", String(parsed.mutationScore)], { encoding: "utf8", timeout: 20_000 });
    expect(thresholdRun.status).toBe(0);
    expect(JSON.parse(thresholdRun.stdout).mutationScore).toBe(parsed.mutationScore);
  }, 20_000);
});
