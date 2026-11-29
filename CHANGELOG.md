# Changelog

All notable changes to killdiff are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.1] - 2026-11-29

### Added
- `--timeout <ms>` sets the time limit for the baseline run and each mutant run (1000 to 86400000 ms). A baseline timeout now reports the limit and names the option.
- The MCP tool `verify_diff_tests` accepts `timeoutMs` with the same bounds.
- `killdiff --version` and `-v` print the package version. Help and the MCP server read the same constant, and a test keeps it equal to `package.json`.

### Fixed
- pnpm projects: a run could rewrite the real tree through the linked `node_modules` (pnpm's pre-run install re-pointed workspace links into the sandbox, which was then deleted), and pnpm 12 refused to run tests under a linked `node_modules`. Each pnpm sandbox now rebuilds that structure, links package contents, copies pnpm state, starts tool caches empty, turns off pnpm's install-before-run check and re-points in-repo links at the sandbox copy, so mutants in directly imported workspace packages are exercised. A `.pnpm` dependency that loads a workspace package still gets the original.
- Rust and Maven: `target` folders are no longer linked into sandboxes, and `CARGO_TARGET_DIR` is always set inside the sandbox, overriding the environment and Cargo config files. Before, binaries built from a mutant could stay in a real target directory and be reused by the next build. Because every sandbox now builds from scratch, these projects run one mutant at a time and large ones may need `--timeout`.
- SARIF output and the README action example report the released version.
- Sandboxes are built and removed asynchronously, so one worker's setup cannot push another worker's run into a false timeout.
- Sandbox cleanup unlinks every link before removing the directory.

### Changed
- README now leads with the problem, a 30-second quick start with recorded output, and install options.

### Added (docs)
- This changelog and a launch post draft (`docs/launch-draft.md`).

## [0.1.0] - 2026-11-21

First public release.

### Added
- Diff-only mutation testing: mutates only executable lines changed in a git range and skips tests, comments, strings, imports and type declarations.
- Mutators for TypeScript/JavaScript, Python, Go and Rust: boundary, equality, logical, boolean and arithmetic operators.
- Isolated parallel sandboxes that never edit the working tree, with a baseline check and a timeout guard for infinite-loop mutants.
- Auto-detection of vitest, jest, pytest, `go test` and `cargo test`, plus `--cmd` to override.
- Reports for the terminal, JSON (`--json`), Markdown (`--markdown`) and SARIF 2.1.0 (`--sarif`), and a `--fail-under` gate.
- `killdiff mcp`: a stdio MCP server exposing `verify_diff_tests` for coding agents.
- A reusable composite GitHub Action (`action.yml`).
- `killdiff --demo`: a self-contained demo on a temporary repo.

[Unreleased]: https://github.com/flipcyde101/killdiff/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/flipcyde101/killdiff/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/flipcyde101/killdiff/releases/tag/v0.1.0
