import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { parseCliArgs } from "../src/cli.js";
import { startMcpStdioServer } from "../src/mcp/server.js";
import { runMutationSuite } from "../src/runner/sandbox.js";
import { generateMutantsForFile } from "../src/mutate/operators.js";

const linkType = process.platform === "win32" ? "junction" : "dir";

function removeTemp(dir: string): void {
  // Unlink links first so test cleanup never walks through them.
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) rmSync(p, { force: true });
      else if (st.isDirectory()) walk(p);
    }
  };
  if (existsSync(dir)) walk(dir);
  rmSync(dir, { recursive: true, force: true });
}

describe("--timeout option", () => {
  it("parses a millisecond timeout and rejects invalid values", () => {
    expect(parseCliArgs(["--timeout", "90000"]).timeoutMs).toBe(90_000);
    expect(parseCliArgs(["main...HEAD", "--timeout", "1000"]).timeoutMs).toBe(1_000);
    expect(parseCliArgs(["--timeout", "86400000"]).timeoutMs).toBe(86_400_000);
    expect(parseCliArgs([]).timeoutMs).toBeUndefined();
    for (const bad of ["0", "999", "abc", "1.5", "-5", "86400001", "1e4", "0x1388"]) {
      expect(() => parseCliArgs(["--timeout", bad])).toThrow(/--timeout/);
    }
    expect(() => parseCliArgs(["--timeout"])).toThrow(/--timeout/);
    expect(() => parseCliArgs(["mcp", "--timeout", "5000"])).toThrow();
  });

  it("documents --timeout in the built CLI help", () => {
    const out = execFileSync(process.execPath, [resolve(process.cwd(), "dist/cli.js"), "--help"], { encoding: "utf8" });
    expect(out).toMatch(/--timeout <ms>/);
  });

  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) removeTemp(tempDirs.pop()!);
  });

  it("applies the timeout to the baseline run and names the option on failure", async () => {
    const repo = mkdtempSync(join(tmpdir(), "kd-timeout-"));
    tempDirs.push(repo);
    const src = "export const limit = 1 + 1;\n";
    writeFileSync(join(repo, "lib.mjs"), src);
    writeFileSync(join(repo, "slow.mjs"), "setTimeout(() => process.exit(0), 1500);\n");
    const mutants = generateMutantsForFile("lib.mjs", src, new Set([1]));
    expect(mutants.length).toBeGreaterThan(0);
    const testCmd = `"${process.execPath}" slow.mjs`;

    await expect(
      runMutationSuite({ repoDir: repo, mutants, testCmd, maxMutants: 1, concurrency: 1, timeoutMs: 1_000 })
    ).rejects.toThrow(/timed out after 1000 ms.*--timeout/);

    const report = await runMutationSuite({ repoDir: repo, mutants, testCmd, maxMutants: 1, concurrency: 1, timeoutMs: 20_000 });
    expect(report.baselineMs).toBeGreaterThanOrEqual(1_000);
    expect(report.totalMutants).toBe(1);
  }, 60_000);
});

describe("MCP verify_diff_tests timeoutMs", () => {
  it("passes a valid timeoutMs to the runner and rejects invalid values", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: Record<string, unknown>[] = [];
    output.on("data", (chunk: Buffer) => {
      for (const l of chunk.toString("utf8").split("\n").filter(Boolean)) lines.push(JSON.parse(l));
    });
    const seen: Array<number | undefined> = [];
    const stop = startMcpStdioServer({
      input,
      output,
      workspaceDir: process.cwd(),
      verifyFn: async (args) => {
        seen.push(args.timeoutMs);
        return { range: "working-tree", testCmd: "x", baselineMs: 1, durationMs: 1, totalMutants: 0, killed: 0, survived: 0, timedOut: 0, mutationScore: 100, results: [] };
      },
    });
    const call = (id: number, extra: string) =>
      input.write(`{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"verify_diff_tests","arguments":{${extra}}}}\n`);
    try {
      call(1, '"timeoutMs":120000');
      call(2, "");
      call(3, '"timeoutMs":999');
      call(4, '"timeoutMs":86400001');
      call(5, '"timeoutMs":"5000"');
      call(6, '"timeoutMs":1500.5');
      call(7, '"timeoutMs":86400000');
      call(8, '"timeoutMs":1000');
      await new Promise((r) => setTimeout(r, 150));
      expect(seen).toEqual([120_000, undefined, 86_400_000, 1_000]);
      for (const id of [3, 4, 5, 6]) {
        const msg = lines.find((m) => m.id === id);
        expect((msg?.error as { code?: number; message?: string } | undefined)?.message).toMatch(/timeoutMs must be an integer 1000\.\.86400000/);
      }
      const list = TOOL_LIST_REQUEST;
      input.write(list);
      await new Promise((r) => setTimeout(r, 50));
      const tools = (lines.find((m) => m.id === 99)?.result as { tools: Array<{ inputSchema: { properties: Record<string, unknown> } }> }).tools;
      expect(tools[0].inputSchema.properties).toHaveProperty("timeoutMs");
    } finally {
      stop();
    }
  });
});

const TOOL_LIST_REQUEST = '{"jsonrpc":"2.0","id":99,"method":"tools/list","params":{}}\n';

describe("dependency directories in sandboxes", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) removeTemp(tempDirs.pop()!);
  });

  it("keeps package-manager writes out of the real node_modules and sees mutants in linked workspace packages", async () => {
    // The repository sits deeper than the sandbox so a wrongly re-pointed outside link breaks.
    const holder = realpathSync(mkdtempSync(join(tmpdir(), "kd-ws-")));
    const repo = join(holder, "nested", "repo");
    mkdirSync(repo, { recursive: true });
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "kd-store-")));
    tempDirs.push(holder, outside);

    // Workspace package linked from node_modules by absolute path, as pnpm and npm workspaces do.
    mkdirSync(join(repo, "packages", "core"), { recursive: true });
    const coreSrc = "export function add(a, b) {\n  return a + b;\n}\n";
    writeFileSync(join(repo, "packages", "core", "index.mjs"), coreSrc);
    writeFileSync(join(repo, "packages", "core", "package.json"), JSON.stringify({ name: "@fx/core", type: "module", main: "index.mjs" }));
    // An external store package, linked from outside the repo.
    mkdirSync(join(outside, "ext"), { recursive: true });
    writeFileSync(join(outside, "ext", "package.json"), JSON.stringify({ name: "ext", main: "index.js" }));
    writeFileSync(join(outside, "ext", "index.js"), "module.exports = 7;\n");

    const nm = join(repo, "node_modules");
    mkdirSync(join(nm, "@fx"), { recursive: true });
    symlinkSync(join(repo, "packages", "core"), join(nm, "@fx", "core"), linkType);
    symlinkSync(join(outside, "ext"), join(nm, "ext"), linkType);
    writeFileSync(join(nm, ".state.json"), "original\n");
    // pnpm layout: .pnpm holds a lock file and its own node_modules with a workspace link.
    mkdirSync(join(nm, ".pnpm", "node_modules", "@fx"), { recursive: true });
    writeFileSync(join(nm, ".pnpm", "lock.yaml"), "lock\n");
    symlinkSync(join(repo, "packages", "core"), join(nm, ".pnpm", "node_modules", "@fx", "core"), linkType);
    mkdirSync(join(nm, ".pnpm-task-run-state-v1"));
    writeFileSync(join(nm, ".pnpm-task-run-state-v1", "latest.json"), "{}\n");

    // The test behaves like pnpm's pre-run install: it rewrites state, relinks the workspace
    // package to the current directory and adds a file, all under ./node_modules.
    writeFileSync(
      join(repo, "test.mjs"),
      [
        'import assert from "node:assert/strict";',
        'import { existsSync, lstatSync, rmSync, symlinkSync, writeFileSync } from "node:fs";',
        'import { createRequire } from "node:module";',
        'import { join } from "node:path";',
        'writeFileSync("node_modules/.state.json", "rewritten by sandbox\\n");',
        'writeFileSync("node_modules/added-by-sandbox.txt", "x");',
        'writeFileSync("node_modules/.pnpm/lock.yaml", "rewritten\\n");',
        'writeFileSync("node_modules/.pnpm/node_modules/hoisted-by-sandbox.txt", "x");',
        'if (!existsSync("node_modules/.pnpm/node_modules/@fx/core/index.mjs")) process.exit(5);',
        'writeFileSync("node_modules/.pnpm-task-run-state-v1/latest.json", "{\\"sandbox\\":true}\\n");',
        'if (!lstatSync("node_modules/.pnpm-task-run-state-v1").isDirectory() || lstatSync("node_modules").isSymbolicLink()) process.exit(3);',
        'rmSync("node_modules/@fx/core", { force: true });',
        `symlinkSync(join(process.cwd(), "packages", "core"), "node_modules/@fx/core", ${JSON.stringify(linkType)});`,
        'assert.equal(createRequire(import.meta.url)("ext"), 7);',
        'const { add } = await import("@fx/core");',
        "assert.equal(add(2, 3), 5);",
        'if (!existsSync("packages/core/index.mjs")) process.exit(4);',
      ].join("\n")
    );

    const mutants = generateMutantsForFile("packages/core/index.mjs", coreSrc, new Set([2]));
    expect(mutants.some((m) => m.original === "+")).toBe(true);
    const report = await runMutationSuite({
      repoDir: repo,
      mutants,
      testCmd: `"${process.execPath}" test.mjs`,
      concurrency: 2,
      maxMutants: 5,
    });

    // The mutated workspace package is the one the test imports, so `+` -> `-` is killed.
    const plus = report.results.find((r) => r.mutant.original === "+");
    expect(plus?.status).toBe("KILLED");

    // The real repository's dependency tree is unchanged.
    expect(realpathSync(join(nm, "@fx", "core"))).toBe(join(repo, "packages", "core"));
    expect(readlinkSync(join(nm, "@fx", "core")).replace(/[\\/]+$/, "")).toBe(join(repo, "packages", "core"));
    expect(readFileSync(join(nm, ".state.json"), "utf8")).toBe("original\n");
    expect(readFileSync(join(nm, ".pnpm-task-run-state-v1", "latest.json"), "utf8")).toBe("{}\n");
    expect(existsSync(join(nm, "added-by-sandbox.txt"))).toBe(false);
    expect(readFileSync(join(nm, ".pnpm", "lock.yaml"), "utf8")).toBe("lock\n");
    expect(existsSync(join(nm, ".pnpm", "node_modules", "hoisted-by-sandbox.txt"))).toBe(false);
    expect(realpathSync(join(nm, ".pnpm", "node_modules", "@fx", "core"))).toBe(join(repo, "packages", "core"));
    expect(readFileSync(join(repo, "packages", "core", "index.mjs"), "utf8")).toBe(coreSrc);
    // Sandbox cleanup removed links only; the linked external package is intact.
    expect(readFileSync(join(outside, "ext", "index.js"), "utf8")).toBe("module.exports = 7;\n");
  }, 60_000);
});
