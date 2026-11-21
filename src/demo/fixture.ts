import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getGitDiffHunks } from "../git/diff.js";
import { generateMutantsForFile } from "../mutate/operators.js";
import { runMutationSuite } from "../runner/sandbox.js";
import type { Mutant, MutationReport } from "../types.js";

export async function runDemoMutationCheck(): Promise<MutationReport> {
  const dir = mkdtempSync(join(tmpdir(), "killdiff-demo-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });

    execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "demo@killdiff.local"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "killdiff demo"], { cwd: dir, stdio: "ignore" });

    // Base commit
    writeFileSync(join(dir, "src", "auth.mjs"), "export function ping() { return true; }\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "chore: base"], { cwd: dir, stdio: "ignore" });

    // Simulated AI-authored PR adding auth/discount logic + hollow tests with 100% line coverage
    writeFileSync(
      join(dir, "src", "auth.mjs"),
      [
        "export function canApproveRefund(amount, role, isSuspended) {",
        "  if (isSuspended === true) return false;",
        "  if (amount <= 500 && role === 'support') return true;",
        "  if (role === 'admin' && amount >= 0) return true;",
        "  return false;",
        "}",
      ].join("\n") + "\n",
      "utf8"
    );

    // Hollow AI tests: execute every branch (high coverage!) but assert almost nothing meaningful
    writeFileSync(
      join(dir, "tests", "auth.test.mjs"),
      [
        'import assert from "node:assert/strict";',
        'import { canApproveRefund } from "../src/auth.mjs";',
        "",
        "// Hollow AI-generated tests: 100% lines hit, weak assertions",
        'assert.equal(typeof canApproveRefund(100, "support", false), "boolean");',
        'assert.equal(canApproveRefund(100, "support", true), false);',
        'assert.ok(canApproveRefund(200, "support", false) !== undefined);',
        'assert.ok(canApproveRefund(1000, "admin", false) !== undefined);',
        'assert.equal(typeof canApproveRefund(900, "guest", false), "boolean");',
      ].join("\n") + "\n",
      "utf8"
    );

    execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "feat: add refund approval logic and tests"], { cwd: dir, stdio: "ignore" });

    const hunks = getGitDiffHunks(dir, "HEAD~1...HEAD");
    const mutants: Mutant[] = [];
    let nextId = 1;
    for (const h of hunks) {
      const src = readFileSync(resolve(dir, h.filePath), "utf8");
      const list = generateMutantsForFile(h.filePath, src, h.changedLines, nextId);
      nextId += list.length;
      mutants.push(...list);
    }

    return await runMutationSuite({
      repoDir: dir,
      mutants,
      testCmd: `"${process.execPath}" tests/auth.test.mjs`,
      range: "HEAD~1...HEAD (demo)",
      concurrency: 4,
      maxMutants: 20,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
