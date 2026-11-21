import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { execFileSync } from "node:child_process";
import { generateMutantsForFile } from "../src/mutate/operators.js";
import { runMutationSuite } from "../src/runner/sandbox.js";
import { getGitDiffHunks, isTestOrNonSourceFile, parseUnifiedZeroDiff } from "../src/git/diff.js";
import { startMcpStdioServer } from "../src/mcp/server.js";
import { parseCliArgs } from "../src/cli.js";
import { formatMarkdownReport } from "../src/report/format.js";
import type { MutationReport } from "../src/types.js";

describe("whole-branch code review regression fixes (C1-C4, I5-I10, M11-M13)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("C1: applies mutant at exact column offset even when operator also appears inside string or earlier on line", async () => {
    const repo = mkdtempSync(join(tmpdir(), "kd-c1-"));
    tempDirs.push(repo);
    const src = [
      'export function check(x, y) {',
      '  return ("x >= 0").length > 0 && x >= 0 && y >= 1 && x > 0;',
      '}',
      "",
    ].join("\n");
    writeFileSync(join(repo, "check.mjs"), src, "utf8");
    // Tests assert x >= 0 boundary strictly (x=0 returns false because x > 0 is false; wait test both x=1 and x=0)
    // Better: two separate functions so each mutant's behavior is unambiguous!
    const src2 = [
      'export function checkStr(x) {',
      '  return ("x >= 0").length > 0 && x >= 0;',
      '}',
      'export function checkOrder(y, x) {',
      '  return y >= 1 && x > 0;',
      '}',
      "",
    ].join("\n");
    writeFileSync(join(repo, "check.mjs"), src2, "utf8");
    writeFileSync(
      join(repo, "test.mjs"),
      [
        'import assert from "node:assert/strict";',
        'import { checkStr, checkOrder } from "./check.mjs";',
        'assert.equal(checkStr(0), true);',
        'assert.equal(checkStr(-1), false);',
        // Hollow for x > 0 (passes x=5, never tests x=0), so mutating x > 0 -> x >= 0 MUST SURVIVE (not syntax-error!)
        'assert.equal(checkOrder(1, 5), true);',
      ].join("\n") + "\n",
      "utf8"
    );

    const mutants = generateMutantsForFile("check.mjs", src2, new Set([2, 5]));
    const strBoundary = mutants.find((m) => m.line === 2 && m.original === ">=" && m.replacement === ">");
    const orderGt = mutants.find((m) => m.line === 5 && m.original === ">" && m.replacement === ">=");
    expect(strBoundary).toBeDefined();
    expect(orderGt).toBeDefined();
    expect((strBoundary as { col?: number }).col).toBeGreaterThan(20);
    expect((orderGt as { col?: number }).col).toBeGreaterThan(20);

    const report = await runMutationSuite({
      repoDir: repo,
      mutants: [strBoundary!, orderGt!],
      testCmd: `"${process.execPath}" test.mjs`,
      concurrency: 2,
    });

    // Line 2 `x >= 0` -> `x > 0` MUST be KILLED by assert.equal(checkStr(0), true) (not mutate the string!)
    expect(report.results[0].status).toBe("KILLED");
    // Line 5 `x > 0` -> `x >= 0` MUST SURVIVE (not mutate `y >= 1` into invalid `y >== 1`!)
    expect(report.results[1].status).toBe("SURVIVED");
  }, 20_000);

  it("C2: action.yml does not use eval or direct ${{ inputs.* }} interpolation inside bash run", () => {
    const yml = readFileSync(join(process.cwd(), "action.yml"), "utf8");
    expect(yml).not.toMatch(/\beval\b/);
    // Ensure bash run block uses env vars rather than raw ${{ inputs.* }} inside run:
    const runSection = yml.slice(yml.indexOf("run:"));
    expect(runSection).not.toContain("${{ inputs.");
  });

  it("C3: rejects git flag/option injection in range (leading dash, leading space + dash, whitespace)", () => {
    const repo = mkdtempSync(join(tmpdir(), "kd-c3-"));
    tempDirs.push(repo);
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });

    expect(() => getGitDiffHunks(repo, "--output=pwned.txt")).toThrow(/range/i);
    expect(() => getGitDiffHunks(repo, " --output=pwned.txt")).toThrow(/range/i);
    expect(() => getGitDiffHunks(repo, "--ext-diff")).toThrow(/range/i);
    expect(() => getGitDiffHunks(repo, "main...HEAD --ext-diff")).toThrow(/range/i);
    expect(() => parseCliArgs([" --output=pwned.txt"])).toThrow();
  });

  it("C4 & I9: MCP finishes queued async tools/call on stdin EOF and enforces strict JSON-RPC id/params validation", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const responses: Record<string, unknown>[] = [];
    output.on("data", (chunk: Buffer) => {
      for (const l of chunk.toString("utf8").split("\n").filter(Boolean)) {
        responses.push(JSON.parse(l) as Record<string, unknown>);
      }
    });

    const stop = startMcpStdioServer({
      input,
      output,
      workspaceDir: process.cwd(),
      verifyFn: async () => {
        await new Promise((r) => setTimeout(r, 80));
        return {
          range: "HEAD~1...HEAD",
          testCmd: "npm test",
          baselineMs: 10,
          durationMs: 80,
          totalMutants: 1,
          killed: 1,
          survived: 0,
          timedOut: 0,
          mutationScore: 100,
          results: [],
        };
      },
    });

    try {
      // I9: boolean id must be rejected with -32600
      input.write('{"jsonrpc":"2.0","id":true,"method":"ping"}\n');
      // I9: non-object params on tools/call must return -32602
      input.write('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":"bad"}\n');
      // I9: invalid maxMutants type/value must return -32602
      input.write('{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"verify_diff_tests","arguments":{"maxMutants":-5}}}\n');
      // C4: async tools/call followed immediately by EOF must still deliver response!
      input.write('{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"verify_diff_tests","arguments":{}}}\n');
      input.end();

      await new Promise((r) => setTimeout(r, 250));

      expect(responses.some((r) => (r.error as { code?: number } | undefined)?.code === -32600 && r.id === null)).toBe(true);
      expect(responses.find((r) => r.id === 2)?.error).toMatchObject({ code: -32602 });
      expect(responses.find((r) => r.id === 3)?.error).toMatchObject({ code: -32602 });
      const call4 = responses.find((r) => r.id === 4);
      expect(call4?.result).toBeDefined();
    } finally {
      stop();
    }
  });

  it("I5 & M12: rejects path traversal in diffs, ignores added '++ b/' body lines, and supports monorepo subdir diffs", () => {
    const maliciousDiff = [
      "diff --git a/../escape.ts b/../escape.ts",
      "--- a/../escape.ts",
      "+++ b/../escape.ts",
      "@@ -1,0 +1,1 @@",
      "+export const x = true;",
      "diff --git a/src/ok.ts b/src/ok.ts",
      "--- a/src/ok.ts",
      "+++ b/src/ok.ts",
      "@@ -1,0 +1,2 @@",
      "+++ b/src/hijack.ts",
      "+export const ok = true;",
    ].join("\n");

    const hunks = parseUnifiedZeroDiff(maliciousDiff);
    expect(hunks.map((h) => h.filePath)).toEqual(["src/ok.ts"]);
    expect([...hunks[0].changedLines]).toEqual([1, 2]);

    // Monorepo subdirectory test
    const repo = mkdtempSync(join(tmpdir(), "kd-mono-"));
    tempDirs.push(repo);
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "t"], { cwd: repo, stdio: "ignore" });
    mkdirSync(join(repo, "packages", "app", "src"), { recursive: true });
    writeFileSync(join(repo, "packages", "app", "src", "a.ts"), "export const a = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "base"], { cwd: repo, stdio: "ignore" });
    writeFileSync(join(repo, "packages", "app", "src", "a.ts"), "export const a = (x: number) => x >= 1;\n", "utf8");

    const subHunks = getGitDiffHunks(join(repo, "packages", "app"));
    expect(subHunks).toHaveLength(1);
    expect(subHunks[0].filePath).toBe("src/a.ts");
  });

  it("I6 & I7 & M11: handles JS regex literals, template ${...}, Rust char literals & #[cfg(test)], Go channels, compact comparisons, multi-line TS interfaces, and .d.mts", () => {
    // JS regex literal with single quote must NOT suppress later mutants, and regex body must NOT mutate
    const jsSrc = [
      "const re = /'/;",
      "const re2 = /a >= b/;",
      "export function f(a, b) {",
      "  const s = `${a >= 1 ? true : false}`;",
      "  if (a<10 || b>0) return true;",
      "  return false;",
      "}",
    ].join("\n");
    const jsMutants = generateMutantsForFile("src/re.js", jsSrc, new Set([1, 2, 4, 5]));
    expect(jsMutants.some((m) => m.line === 2)).toBe(false);
    expect(jsMutants.some((m) => m.line === 4 && m.original === ">=")).toBe(true);
    expect(jsMutants.some((m) => m.line === 5 && m.original === "<")).toBe(true);
    expect(jsMutants.some((m) => m.line === 5 && m.original === ">")).toBe(true);

    // Rust char literal `'"'` must NOT break subsequent mutants, and #[cfg(test)] must be skipped
    const rsSrc = [
      "pub fn f(x: i32) -> bool {",
      "    let c = '\"';",
      "    x >= 10",
      "}",
      "#[cfg(test)]",
      "mod tests {",
      "    fn t() { assert!(1 >= 0); }",
      "}",
    ].join("\n");
    const rsMutants = generateMutantsForFile("src/lib.rs", rsSrc, new Set([2, 3, 7]));
    expect(rsMutants.some((m) => m.line === 3 && m.original === ">=")).toBe(true);
    expect(rsMutants.some((m) => m.line === 7)).toBe(false);

    // Go channel `<-` must NOT be mutated into `<=-`
    const goSrc = [
      "package main",
      "func send(ch chan int, v int) {",
      "    ch <- v + 1",
      "}",
    ].join("\n");
    const goMutants = generateMutantsForFile("pkg/send.go", goSrc, new Set([3]));
    expect(goMutants.some((m) => m.original === "<")).toBe(false);
    expect(goMutants.some((m) => m.original === "+")).toBe(true);

    // Multi-line TS interface must NOT mutate `enabled: true;`
    const tsSrc = [
      "export interface Config {",
      "  enabled: true;",
      "}",
      "export const live = true;",
    ].join("\n");
    const tsMutants = generateMutantsForFile("src/cfg.ts", tsSrc, new Set([2, 4]));
    expect(tsMutants.some((m) => m.line === 2)).toBe(false);
    expect(tsMutants.some((m) => m.line === 4 && m.original === "true")).toBe(true);

    // Declaration files case-insensitive
    expect(isTestOrNonSourceFile("src/types.d.mts")).toBe(true);
    expect(isTestOrNonSourceFile("src/types.d.cts")).toBe(true);
    expect(isTestOrNonSourceFile("src/TYPES.D.TS")).toBe(true);
  });

  it("I8: preserves dist/ inside isolated sandboxes so dist-importing tests pass baseline", async () => {
    const repo = mkdtempSync(join(tmpdir(), "kd-dist-"));
    tempDirs.push(repo);
    mkdirSync(join(repo, "dist"), { recursive: true });
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "dist", "helper.mjs"), "export const BASE = 10;\n", "utf8");
    const src = "import { BASE } from '../dist/helper.mjs';\nexport const ok = (x) => x >= BASE;\n";
    writeFileSync(join(repo, "src", "app.mjs"), src, "utf8");
    writeFileSync(
      join(repo, "test.mjs"),
      'import assert from "node:assert/strict";\nimport { ok } from "./src/app.mjs";\nassert.equal(ok(10), true);\nassert.equal(ok(9), false);\n',
      "utf8"
    );

    const mutants = generateMutantsForFile("src/app.mjs", src, new Set([2]));
    const report = await runMutationSuite({
      repoDir: repo,
      mutants,
      testCmd: `"${process.execPath}" test.mjs`,
    });
    expect(report.killed).toBe(mutants.length);
  }, 15_000);

  it("I10 & M13: rejects whitespace --cmd, conflicting mcp flags, and safely fences backticks in Markdown", () => {
    expect(() => parseCliArgs(["--cmd", "   "])).toThrow();
    expect(() => parseCliArgs(["mcp", "--json"])).toThrow();
    expect(() => parseCliArgs(["main...HEAD", "mcp"])).toThrow();

    const report: MutationReport = {
      range: "main...HEAD",
      testCmd: "npm test",
      baselineMs: 10,
      durationMs: 20,
      totalMutants: 1,
      killed: 0,
      survived: 1,
      timedOut: 0,
      mutationScore: 0,
      results: [
        {
          mutant: {
            id: 1,
            filePath: "src/t.ts",
            line: 1,
            col: 15,
            operator: "BOUNDARY",
            original: ">=",
            replacement: ">",
            lineText: "const s = `a >= 1` || x >= 1;",
            mutatedLineText: "const s = `a >= 1` || x > 1;",
          } as MutationReport["results"][number]["mutant"],
          status: "SURVIVED",
          durationMs: 10,
        },
      ],
    };
    const md = formatMarkdownReport(report);
    // Double-backtick fence wraps line containing single backticks cleanly
    expect(md).toContain("``const s = `a >= 1` \\|\\| x >= 1;``");
  });
});
