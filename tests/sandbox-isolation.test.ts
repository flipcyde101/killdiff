import { describe, it, expect, afterEach } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createIsolatedWorkspace, removeDirSafe, runMutationSuite } from "../src/runner/sandbox.js";
import { generateMutantsForFile } from "../src/mutate/operators.js";

const linkType = process.platform === "win32" ? "junction" : "dir";
const tempDirs: string[] = [];

function temp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function put(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function removeTemp(dir: string): void {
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

afterEach(() => {
  while (tempDirs.length > 0) removeTemp(tempDirs.pop()!);
});

const isLink = (p: string) => lstatSync(p).isSymbolicLink();

describe("sandbox dependency layouts", () => {
  it("links node_modules as one directory outside pnpm projects", async () => {
    const repo = temp("kd-npm-");
    put(join(repo, "package-lock.json"), "{}\n");
    put(join(repo, "node_modules", "left", "index.js"), "module.exports = 1;\n");
    const box = await createIsolatedWorkspace(repo);
    try {
      expect(isLink(join(box, "node_modules"))).toBe(true);
      expect(realpathSync(join(box, "node_modules"))).toBe(join(repo, "node_modules"));
    } finally {
      await removeDirSafe(box);
    }
    expect(readFileSync(join(repo, "node_modules", "left", "index.js"), "utf8")).toBe("module.exports = 1;\n");
  });

  it("gives a pnpm sandbox its own tree with one link per store entry and empty caches", async () => {
    const repo = temp("kd-pnpm-");
    const nm = join(repo, "node_modules");
    const entry = join(nm, ".pnpm", "@scope+dep@1.0.0");
    put(join(entry, "node_modules", "@scope", "dep", "index.js"), "module.exports = 2;\n");
    put(join(nm, ".pnpm", "lock.yaml"), "lock\n");
    put(join(nm, ".vite", "results.json"), "real\n");
    put(join(nm, ".bin", "tool.cmd"), "@echo off\n");
    put(join(nm, ".modules.yaml"), "state\n");
    mkdirSync(join(nm, "@scope"), { recursive: true });
    symlinkSync(join(entry, "node_modules", "@scope", "dep"), join(nm, "@scope", "dep"), linkType);

    const box = await createIsolatedWorkspace(repo);
    try {
      const boxNm = join(box, "node_modules");
      for (const real of [boxNm, join(boxNm, ".pnpm"), join(boxNm, "@scope"), join(boxNm, ".vite"), join(boxNm, ".bin")]) {
        expect(isLink(real)).toBe(false);
      }
      expect(isLink(join(boxNm, ".pnpm", "@scope+dep@1.0.0"))).toBe(true);
      expect(readdirSync(join(boxNm, ".vite"))).toEqual([]);
      expect(readFileSync(join(boxNm, "@scope", "dep", "index.js"), "utf8")).toBe("module.exports = 2;\n");
      writeFileSync(join(boxNm, ".vite", "results.json"), "sandbox\n");
      writeFileSync(join(boxNm, ".bin", "tool.cmd"), "sandbox\n");
      writeFileSync(join(boxNm, ".modules.yaml"), "sandbox\n");
      writeFileSync(join(boxNm, ".pnpm", "lock.yaml"), "sandbox\n");
    } finally {
      await removeDirSafe(box);
    }
    expect(readFileSync(join(nm, ".vite", "results.json"), "utf8")).toBe("real\n");
    expect(readFileSync(join(nm, ".bin", "tool.cmd"), "utf8")).toBe("@echo off\n");
    expect(readFileSync(join(nm, ".modules.yaml"), "utf8")).toBe("state\n");
    expect(readFileSync(join(nm, ".pnpm", "lock.yaml"), "utf8")).toBe("lock\n");
    expect(readFileSync(join(entry, "node_modules", "@scope", "dep", "index.js"), "utf8")).toBe("module.exports = 2;\n");
  });

  it("treats a package inside a pnpm workspace as pnpm", async () => {
    const root = temp("kd-sub-");
    put(join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
    const pkg = join(root, "packages", "app");
    put(join(pkg, "node_modules", "left", "index.js"), "module.exports = 1;\n");
    const box = await createIsolatedWorkspace(pkg);
    try {
      expect(isLink(join(box, "node_modules"))).toBe(false);
      expect(isLink(join(box, "node_modules", "left"))).toBe(true);
    } finally {
      await removeDirSafe(box);
    }
    expect(existsSync(join(pkg, "node_modules", "left", "index.js"))).toBe(true);
  });

  it("builds sandboxes without blocking the event loop", async () => {
    const repo = temp("kd-async-");
    put(join(repo, "node_modules", ".modules.yaml"), "x\n");
    for (let i = 0; i < 80; i++) put(join(repo, "node_modules", `p${i}`, "index.js"), "x\n");
    let ticked = false;
    setImmediate(() => {
      ticked = true;
    });
    const pending = createIsolatedWorkspace(repo);
    const box = await pending;
    try {
      expect(ticked).toBe(true);
      expect(readdirSync(join(box, "node_modules"))).toHaveLength(81);
    } finally {
      await removeDirSafe(box);
    }
  });
});

describe("pnpm sandbox environment", () => {
  const check = (expected: string) =>
    [
      "const a = process.env.npm_config_verify_deps_before_run ?? 'unset';",
      "const b = process.env.pnpm_config_verify_deps_before_run ?? 'unset';",
      `if (a !== '${expected}' || b !== '${expected}') process.exit(3);`,
    ].join("\n");

  for (const [label, marker, expected] of [
    ["turns off pnpm's install-before-run check in pnpm projects", "pnpm-lock.yaml", "false"],
    ["leaves package-manager settings alone elsewhere", "package-lock.json", "unset"],
  ]) {
    it(label, async () => {
      const repo = temp("kd-env-");
      const src = "export const n = 1 + 1;\n";
      put(join(repo, "lib.mjs"), src);
      put(join(repo, marker), "{}\n");
      put(join(repo, "t.mjs"), check(expected));
      const saved = { ...process.env };
      delete process.env.npm_config_verify_deps_before_run;
      delete process.env.pnpm_config_verify_deps_before_run;
      try {
        const report = await runMutationSuite({
          repoDir: repo,
          mutants: generateMutantsForFile("lib.mjs", src, new Set([1])),
          testCmd: `"${process.execPath}" t.mjs`,
          maxMutants: 1,
          concurrency: 1,
        });
        expect(report.totalMutants).toBe(1);
        expect(report.survived).toBe(1);
      } finally {
        for (const key of ["npm_config_verify_deps_before_run", "pnpm_config_verify_deps_before_run"]) {
          if (saved[key] !== undefined) process.env[key] = saved[key];
        }
      }
    });
  }
});

describe("build output isolation", () => {
  it("never shares Cargo or Maven target directories, and keeps an ordinary target folder", async () => {
    const repo = temp("kd-target-");
    put(join(repo, "Cargo.toml"), "[workspace]\n");
    put(join(repo, "target", "debug", "app"), "real build\n");
    put(join(repo, "java", "pom.xml"), "<project/>\n");
    put(join(repo, "java", "target", "app.jar"), "real jar\n");
    put(join(repo, "src", "target", "keep.txt"), "source folder\n");

    const box = await createIsolatedWorkspace(repo);
    try {
      expect(existsSync(join(box, "target"))).toBe(false);
      expect(existsSync(join(box, "java", "target"))).toBe(false);
      expect(isLink(join(box, "src", "target"))).toBe(false);
      expect(readFileSync(join(box, "src", "target", "keep.txt"), "utf8")).toBe("source folder\n");
      put(join(box, "target", "debug", "app"), "mutant build\n");
    } finally {
      await removeDirSafe(box);
    }
    expect(readFileSync(join(repo, "target", "debug", "app"), "utf8")).toBe("real build\n");
  });

  it("redirects an environment CARGO_TARGET_DIR into the sandbox", async () => {
    const repo = temp("kd-cargo-env-");
    const shared = temp("kd-shared-target-");
    const src = "export const n = 1 + 1;\n";
    put(join(repo, "lib.mjs"), src);
    put(
      join(repo, "t.mjs"),
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'import { join, resolve } from "node:path";',
        "const dir = process.env.CARGO_TARGET_DIR;",
        'if (resolve(dir) !== resolve("target")) process.exit(3);',
        "mkdirSync(dir, { recursive: true });",
        'writeFileSync(join(dir, "marker"), "x");',
      ].join("\n")
    );
    const previous = process.env.CARGO_TARGET_DIR;
    process.env.CARGO_TARGET_DIR = shared;
    try {
      const report = await runMutationSuite({
        repoDir: repo,
        mutants: generateMutantsForFile("lib.mjs", src, new Set([1])),
        testCmd: `"${process.execPath}" t.mjs`,
        maxMutants: 1,
        concurrency: 1,
      });
      expect(report.totalMutants).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.CARGO_TARGET_DIR;
      else process.env.CARGO_TARGET_DIR = previous;
    }
    expect(readdirSync(shared)).toEqual([]);
  });
});
