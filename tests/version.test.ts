import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { KILLDIFF_VERSION } from "../src/version.js";
import { parseCliArgs } from "../src/cli.js";
import { formatSarifReport } from "../src/report/format.js";

const pkg = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8"));

describe("version reporting", () => {
  it("matches package.json", () => {
    expect(KILLDIFF_VERSION).toBe(pkg.version);
  });

  it("reports the same version in SARIF output and the README action example", () => {
    const report = { range: "x", testCmd: "x", baselineMs: 0, durationMs: 0, totalMutants: 0, killed: 0, survived: 0, timedOut: 0, mutationScore: 100, results: [] };
    expect(JSON.parse(formatSarifReport(report)).runs[0].tool.driver.version).toBe(pkg.version);
    expect(readFileSync(resolve(process.cwd(), "README.md"), "utf8")).toContain(`flipcyde101/killdiff@v${pkg.version}`);
  });

  it("parses --version and -v as version mode", () => {
    expect(parseCliArgs(["--version"]).mode).toBe("version");
    expect(parseCliArgs(["-v"]).mode).toBe("version");
    expect(parseCliArgs(["main...HEAD", "--version"]).mode).toBe("version");
  });

  it("prints only the version from the built CLI and exits 0", () => {
    const cliPath = resolve(process.cwd(), "dist", "cli.js");
    const stdout = execFileSync(process.execPath, [cliPath, "--version"], { encoding: "utf8" });
    expect(stdout.trim()).toBe(pkg.version);
  });

  it("shows the same version in --help", () => {
    const cliPath = resolve(process.cwd(), "dist", "cli.js");
    const stdout = execFileSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
    expect(stdout.startsWith(`killdiff v${pkg.version} `)).toBe(true);
    expect(stdout).toContain("-v, --version");
  });
});
