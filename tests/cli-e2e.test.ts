import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

describe("built dist/cli.js --demo end-to-end", () => {
  it("runs --demo on a real temp git repo with hollow AI tests and catches surviving mutants", () => {
    const cliPath = resolve(process.cwd(), "dist", "cli.js");
    const stdout = execFileSync(process.execPath, [cliPath, "--demo", "--json"], { encoding: "utf8" });
    const parsed = JSON.parse(stdout);
    expect(parsed.totalMutants).toBeGreaterThanOrEqual(4);
    expect(parsed.survived).toBeGreaterThanOrEqual(2);
    expect(parsed.mutationScore).toBeLessThan(80);
  }, 20_000);
});
