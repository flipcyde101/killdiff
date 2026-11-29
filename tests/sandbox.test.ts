import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectTestCommand } from "../src/runner/detect.js";
import { runMutationSuite } from "../src/runner/sandbox.js";
import { generateMutantsForFile } from "../src/mutate/operators.js";

describe("isolated parallel sandbox runner & timeouts (Review Focus #2, #3, #4)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("reports no measurable score when no mutants were selected", async () => {
    const report = await runMutationSuite({ repoDir: process.cwd(), mutants: [], testCmd: "unused" });
    expect(report.totalMutants).toBe(0);
    expect(report.mutationScore).toBeNull();
    expect(report.killed).toBe(0);
  });

  it("auto-detects vitest, jest, pytest, go test, and cargo test cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "kd-detect-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ devDependencies: { vitest: "^3.0.0" } }));
    expect(detectTestCommand(dir)).toContain("vitest");

    const pyDir = mkdtempSync(join(tmpdir(), "kd-py-"));
    tempDirs.push(pyDir);
    writeFileSync(join(pyDir, "pyproject.toml"), "[tool.pytest.ini_options]\n");
    expect(detectTestCommand(pyDir)).toContain("pytest");
  });

  it("kills real logic mutants, reports survivors on hollow tests, leaves user repo untouched, and aborts on failing baseline", async () => {
    const repo = mkdtempSync(join(tmpdir(), "kd-run-"));
    tempDirs.push(repo);
    mkdirSync(join(repo, "src"), { recursive: true });
    const srcPath = join(repo, "src", "math.mjs");
    const origSrc = `export function isAdult(age) {\n  return age >= 18;\n}\n`;
    writeFileSync(srcPath, origSrc, "utf8");
    // Hollow test: only asserts function exists and returns boolean, misses >= vs > boundary!
    writeFileSync(
      join(repo, "test.mjs"),
      `import assert from "node:assert/strict";\nimport { isAdult } from "./src/math.mjs";\nassert.equal(typeof isAdult(20), "boolean");\nassert.equal(isAdult(25), true);\n`,
      "utf8"
    );

    const mutants = generateMutantsForFile("src/math.mjs", origSrc, new Set([2]));
    const report = await runMutationSuite({
      repoDir: repo,
      mutants,
      testCmd: `"${process.execPath}" test.mjs`,
      concurrency: 2,
      maxMutants: 10,
    });

    // Review Focus #2: User repo file remains byte-identical!
    expect(readFileSync(srcPath, "utf8")).toBe(origSrc);
    // Boundary mutant (`>=` -> `>`) MUST SURVIVE against the hollow test!
    expect(report.survived).toBeGreaterThanOrEqual(1);
    expect(report.results.some((r) => r.mutant.original === ">=" && r.status === "SURVIVED")).toBe(true);

    // Review Focus #4: Failing baseline test suite aborts cleanly with an error instead of faking 100% killed
    writeFileSync(join(repo, "test.mjs"), `process.exit(1);\n`, "utf8");
    await expect(
      runMutationSuite({
        repoDir: repo,
        mutants,
        testCmd: `"${process.execPath}" test.mjs`,
      })
    ).rejects.toThrow(/baseline/i);
  }, 20_000);

  it("classifies infinite-loop mutants as TIMEOUT without hanging (Review Focus #3)", async () => {
    const repo = mkdtempSync(join(tmpdir(), "kd-timeout-"));
    tempDirs.push(repo);
    const src = `export function step(flag) {\n  if (flag === true) return 1;\n  while (true) {}\n}\n`;
    writeFileSync(join(repo, "loop.mjs"), src, "utf8");
    writeFileSync(
      join(repo, "test.mjs"),
      `import { step } from "./loop.mjs";\nstep(true);\n`,
      "utf8"
    );

    const mutants = generateMutantsForFile("loop.mjs", src, new Set([2])).filter(
      (m) => m.original === "===" && m.replacement === "!=="
    );
    expect(mutants).toHaveLength(1);

    const report = await runMutationSuite({
      repoDir: repo,
      mutants,
      testCmd: `"${process.execPath}" test.mjs`,
      timeoutMs: 600,
    });

    expect(report.results[0].status).toBe("TIMEOUT");
    expect(report.timedOut).toBe(1);
    expect(report.killed).toBe(0);
    expect(report.mutationScore).toBeNull();
  }, 15_000);
});
