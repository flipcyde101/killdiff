# killdiff

**Zero-config polyglot diff-only mutation tester that catches hollow AI-generated tests in seconds. CLI, stdio MCP server (`verify_diff_tests`), and GitHub Action with zero runtime dependencies.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node >=24](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-informational.svg)](#architecture)
[![M8ven Score](https://m8ven.ai/badge/mcp/flipcyde101-killdiff-tsxqnm?v=9919948804fa98416da2350c0766881c)](https://m8ven.ai/mcp/flipcyde101-killdiff-tsxqnm?s=readme)

[![Watch the 15-second killdiff demo](https://github.com/flipcyde101/killdiff/releases/download/v0.1.0/killdiff-poster.png)](https://github.com/flipcyde101/killdiff/releases/download/v0.1.0/killdiff-demo.mp4)

[Watch the 15-second killdiff demo (MP4)](https://github.com/flipcyde101/killdiff/releases/download/v0.1.0/killdiff-demo.mp4)

---

## Catch Hollow AI Tests in Seconds (Zero Setup)

```bash
npx killdiff --demo
```

Spins up a temporary git repo with a simulated refund-approval PR (`src/auth.mjs` + weak unit tests that pass baseline), mutates only the changed diff lines in parallel isolated sandboxes, and reports the mutations the tests missed (`25%` score: 3 killed, 9 survived out of 12 mutants).

---

## Quick Start

```bash
# Mutate only lines changed against main
npx killdiff main...HEAD

# Enforce an 80% mutation score gate in CI with Markdown PR table
npx killdiff origin/main...HEAD --max 25 --fail-under 80 --markdown

# Output SARIF 2.1.0 for GitHub Code Scanning
npx killdiff main...HEAD --sarif > killdiff.sarif

# Override test runner explicitly
npx killdiff main...HEAD --cmd "pytest -q"
```

The score is measured only when at least one mutant ran and none timed out.
An empty run or any timeout produces a null score in JSON and an unmeasured
result in text and Markdown. Timed-out mutants are reported separately from
mutants whose test command exits nonzero. A nonzero exit can also be caused by
a setup or syntax failure, so inspect the result before attributing it to a
specific assertion. A surviving mutation can be equivalent. When `--fail-under` is set, an unmeasured score exits 1
instead of passing the threshold. Review the diff and rerun timed-out cases
before treating the result as evidence of test strength.

---

## Connect to Your Coding Agent (Stdio MCP)

`killdiff mcp` exposes `verify_diff_tests` so **Antigravity**, Claude Code, Codex, Cursor, and OpenCode can verify their own newly written tests actually kill logic mutations before handing a PR back to you.

```json
{
  "mcpServers": {
    "killdiff": {
      "command": "npx",
      "args": ["-y", "killdiff", "mcp"]
    }
  }
}
```

---

## Reusable GitHub Action

```yaml
- uses: flipcyde101/killdiff@v0.1.0
  with:
    range: origin/main...HEAD
    max-mutants: 25
    fail-under: 80
```

---

## How `killdiff` Stays Fast & Safe

- **Diff-only scope:** Parses `git diff --unified=0` so only executable code on changed lines is mutated (skips test files, comments, strings, imports, and type declarations).
- **Polyglot on Day 1:** Mutates TypeScript/JavaScript, Python, Go, and Rust across boundary (`>=`/`>`, `<=`/`<`), equality (`===`/`!==`, `==`/`!=`), logical (`&&`/`||`, `and`/`or`), boolean (`true`/`false`, `True`/`False`), and arithmetic (`+`/`-`) operators.
- **Isolated parallel sandboxes:** Never edits your real working tree. Creates ephemeral temp workspaces symlinking/junctioning `node_modules`/`.venv`/`target` for fast setup and cleans up automatically.
- **Baseline & timeout guards:** Verifies baseline tests pass before mutating, caps runs with `--max 25`, and reports timed-out mutants separately as inconclusive.

---

## Honest Comparison

| Feature | `killdiff` | StrykerJS / `mutmut` | `cargo-mutants` | Static AI-slop linters |
|---|---|---|---|---|
| **Languages** | TS/JS, Python, Go, Rust | Single-language silos | Rust only | Regex/AST heuristics |
| **Config required** | **Zero config** (auto-detects runner) | Per-project config file | Minimal | Minimal |
| **Closed-loop agent MCP (`verify_diff_tests`)** | **Yes** | No | No | No |
| **Finds sampled changes that tests do not catch** | **Yes, on supported changed lines** | Yes | Yes | No |
| **Where competitors win** | (Lexical diff-scoped speed) | Full compiler-AST mutators across entire repositories | Deep Rust compiler integration & AST mutants | Instant millisecond feedback without running test suites |

---

## Architecture

```mermaid
flowchart LR
    Diff["git diff --unified=0\n(Changed lines only)"] --> Lexer["Comment & String-Aware\nPolyglot Mutator\n(TS/JS · Py · Go · Rust)"]
    Lexer --> Pool["Parallel Isolated Sandboxes\n(junction/symlink deps +\n2.5x baseline timeout)"]
    Pool --> Report["Terminal · Markdown PR · SARIF 2.1.0\n+ Stdio MCP (verify_diff_tests)"]
```

---

## Local Agent Reliability Suite

- **[kvdiff](https://github.com/flipcyde101/kvdiff)**: Zero-code local proxy pinpointing the exact UTF-8 byte breaking your LLM prompt cache (`Anthropic`, `OpenAI`, `Gemini/Antigravity`, `llama.cpp`/vLLM).
- **[boxcheck](https://github.com/flipcyde101/boxcheck)**: Local DOM geometry, CSS cascade, and layout-collision oracle (CLI + MCP) over raw Node 24 WebSocket CDP.
- **killdiff** *(this repo)*: Zero-config polyglot diff-only mutation tester catching hollow AI-generated tests (CLI + MCP + GitHub Action).

## License

[MIT](./LICENSE)
