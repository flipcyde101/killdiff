import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function detectTestCommand(repoDir: string): string {
  const pkgPath = join(repoDir, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
      if (allDeps.vitest) return "npx vitest run";
      if (allDeps.jest) return "npx jest --runInBand";
      if (pkg.scripts?.test && !pkg.scripts.test.includes("no test specified")) {
        return process.platform === "win32" ? "npm.cmd test" : "npm test";
      }
    } catch {
      // fall through
    }
  }

  if (
    existsSync(join(repoDir, "pyproject.toml")) ||
    existsSync(join(repoDir, "pytest.ini")) ||
    existsSync(join(repoDir, "requirements.txt"))
  ) {
    return "pytest -q";
  }

  if (existsSync(join(repoDir, "go.mod"))) {
    return "go test ./...";
  }

  if (existsSync(join(repoDir, "Cargo.toml"))) {
    return "cargo test";
  }

  throw new Error(
    `Could not auto-detect test runner in ${repoDir}. Pass --cmd "<test command>" explicitly.`
  );
}
