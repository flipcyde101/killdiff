import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getGitDiffHunks, resolveContainedPath, validateGitRange } from "./git/diff.js";
import { generateMutantsForFile } from "./mutate/operators.js";
import { detectTestCommand } from "./runner/detect.js";
import { runMutationSuite } from "./runner/sandbox.js";
import { formatMarkdownReport, formatSarifReport, formatTerminalReport } from "./report/format.js";
import { startMcpStdioServer } from "./mcp/server.js";
import { runDemoMutationCheck } from "./demo/fixture.js";
import type { Mutant } from "./types.js";
import { KILLDIFF_VERSION } from "./version.js";

export interface ParsedCliArgs {
  mode: "help" | "version" | "run" | "mcp" | "demo";
  range?: string;
  testCmd?: string;
  maxMutants: number;
  concurrency: number;
  failUnder?: number;
  timeoutMs?: number;
  format: "terminal" | "json" | "markdown" | "sarif";
}

function printHelp(): void {
  console.log(`killdiff v${KILLDIFF_VERSION} -Polyglot diff-only mutation tester for hollow AI tests (CLI + MCP)

Usage:
  killdiff [git-range] [options]    Mutate changed lines in git diff (default: unstaged diff)
  killdiff mcp                      Run stdio MCP server (verify_diff_tests) for coding agents
  killdiff --demo [options]         Run self-contained demo catching hollow AI tests in seconds

Options:
  --cmd <command>                   Override test runner command (auto-detects vitest/jest/pytest/go/cargo)
  --max <n>                         Maximum mutants to run (default: 25)
  --concurrency <n>                 Parallel worker sandboxes (default: 4)
  --fail-under <pct>                Exit code 1 if mutation score is below <pct> (0-100)
  --timeout <ms>                    Time limit for the baseline run and each mutant run
                                    (default: 60000 baseline, 2.5x baseline per mutant)
  --json                            Output JSON report
  --markdown                        Output Markdown PR summary table
  --sarif                           Output SARIF 2.1.0 report
  -h, --help                        Show this help
  -v, --version                     Show version`);
}

const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 86_400_000;

function requireVal(argv: string[], i: number, flag: string): string {
  const v = argv[i + 1];
  if (!v || v.trim().startsWith("-")) throw new Error(`Missing value for ${flag}`);
  return v;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = {
    mode: "run",
    maxMutants: 25,
    concurrency: 4,
    format: "terminal",
  };

  let explicitFormat = false;
  let explicitDemo = false;
  let explicitMcp = false;
  let explicitRunOption = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      parsed.mode = "help";
      return parsed;
    } else if (arg === "-v" || arg === "--version") {
      parsed.mode = "version";
      return parsed;
    } else if (arg === "mcp") {
      explicitMcp = true;
      parsed.mode = "mcp";
    } else if (arg === "--demo") {
      explicitDemo = true;
      parsed.mode = "demo";
    } else if (arg === "--json") {
      explicitFormat = true;
      parsed.format = "json";
    } else if (arg === "--markdown") {
      explicitFormat = true;
      parsed.format = "markdown";
    } else if (arg === "--sarif") {
      explicitFormat = true;
      parsed.format = "sarif";
    } else if (arg === "--cmd") {
      const cmd = requireVal(argv, i, "--cmd").trim();
      if (!cmd) throw new Error("--cmd must be a non-empty command");
      parsed.testCmd = cmd;
      explicitRunOption = true;
      i++;
    } else if (arg === "--max") {
      const n = Number(requireVal(argv, i, "--max"));
      if (!Number.isInteger(n) || n < 1 || n > 500) throw new Error("--max must be an integer 1..500");
      parsed.maxMutants = n;
      explicitRunOption = true;
      i++;
    } else if (arg === "--concurrency") {
      const n = Number(requireVal(argv, i, "--concurrency"));
      if (!Number.isInteger(n) || n < 1 || n > 16) throw new Error("--concurrency must be an integer 1..16");
      parsed.concurrency = n;
      explicitRunOption = true;
      i++;
    } else if (arg === "--timeout") {
      const raw = requireVal(argv, i, "--timeout");
      const n = Number(raw);
      if (!/^[0-9]+$/.test(raw.trim()) || !Number.isSafeInteger(n) || n < MIN_TIMEOUT_MS || n > MAX_TIMEOUT_MS) {
        throw new Error(`--timeout must be an integer number of milliseconds ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS}`);
      }
      parsed.timeoutMs = n;
      explicitRunOption = true;
      i++;
    } else if (arg === "--fail-under") {
      const n = Number(requireVal(argv, i, "--fail-under"));
      if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error("--fail-under must be 0..100");
      parsed.failUnder = n;
      explicitRunOption = true;
      i++;
    } else if (!arg.trim().startsWith("-") && !parsed.range) {
      const validated = validateGitRange(arg);
      if (!validated) throw new Error("Git range cannot be empty");
      parsed.range = validated;
    } else {
      throw new Error(`Unknown argument "${arg}". Run \`killdiff --help\`.`);
    }
  }

  if (explicitMcp && (explicitDemo || explicitFormat || explicitRunOption || parsed.range)) {
    throw new Error("`killdiff mcp` cannot be combined with CLI run/format options or a git range.");
  }

  return parsed;
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.mode === "help") {
    printHelp();
    return;
  }
  if (args.mode === "version") {
    console.log(KILLDIFF_VERSION);
    return;
  }

  if (args.mode === "mcp") {
    startMcpStdioServer({ workspaceDir: process.cwd() });
    return;
  }

  const report =
    args.mode === "demo"
      ? await runDemoMutationCheck()
      : await (async () => {
          const repoDir = process.cwd();
          const hunks = getGitDiffHunks(repoDir, args.range);
          const mutants: Mutant[] = [];
          let nextId = 1;
          for (const h of hunks) {
            const src = readFileSync(resolveContainedPath(repoDir, h.filePath), "utf8");
            const list = generateMutantsForFile(h.filePath, src, h.changedLines, nextId);
            nextId += list.length;
            mutants.push(...list);
          }
          const testCmd = args.testCmd ?? detectTestCommand(repoDir);
          return runMutationSuite({
            repoDir,
            mutants,
            testCmd,
            range: args.range ?? "working-tree",
            concurrency: args.concurrency,
            maxMutants: args.maxMutants,
            timeoutMs: args.timeoutMs,
          });
        })();

  if (args.format === "json") {
    console.log(JSON.stringify(report, null, 2));
  } else if (args.format === "markdown") {
    console.log(formatMarkdownReport(report));
  } else if (args.format === "sarif") {
    console.log(formatSarifReport(report));
  } else {
    console.log(formatTerminalReport(report));
  }

  if (args.failUnder !== undefined && report.mutationScore < args.failUnder) {
    process.exitCode = 1;
  }
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(fileURLToPath(import.meta.url)).toLowerCase() ===
      realpathSync(resolve(process.argv[1])).toLowerCase()
    );
  } catch {
    return resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase();
  }
}

if (isDirectEntry()) {
  main().catch((err) => {
    console.error(`[killdiff] Error: ${(err as Error).message}`);
    process.exitCode = 1;
  });
}
