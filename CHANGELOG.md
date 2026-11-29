# Changelog

All notable changes to killdiff are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.1] - 2026-11-30

### Added
- `killdiff --version` and `-v` print the package version. Help and the MCP server read the same constant, and a test keeps it equal to `package.json`.

### Changed
- README now leads with the problem, a 30-second quick start with recorded output, and install options.

### Documentation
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
[0.1.1]: https://github.com/flipcyde101/killdiff/releases/tag/v0.1.1
[0.1.0]: https://github.com/flipcyde101/killdiff/releases/tag/v0.1.0
