# Launch post draft (not sent)

Status: DRAFT. Nothing here has been posted. Posting needs the owner's approval.

## Channel 1: Hacker News (Show HN)

**Title:** Show HN: Killdiff - mutation-test only the lines your PR changed

**Body:**

AI coding agents write tests that pass. Passing is not the same as checking. I kept getting PRs where the new tests ran the new code but would not fail if the logic was wrong.

killdiff takes a git range, makes small logic changes (flip `<=` to `<`, `&&` to `||`, `true` to `false`) to only the changed lines, and reruns your tests against each one in an isolated copy of the repo. Any change your tests miss is listed as a survivor.

Because it only touches the diff, a run takes seconds. It works on TypeScript/JavaScript, Python, Go and Rust with no config, and has no runtime dependencies.

Try it with no setup: `npx killdiff --demo`. On the built-in demo, 9 of 12 mutants survive a test file that passes.

It also runs as an MCP server, so an agent can check its own tests before handing work back, and as a GitHub Action with a score gate.

Limits, so nobody is surprised: the mutators are lexical, not compiler-AST based, so StrykerJS, mutmut and cargo-mutants go deeper on a single language. killdiff trades depth for speed and for working across languages on a diff.

Repo: https://github.com/flipcyde101/killdiff (MIT)

## Channel 2: r/programming or r/ExperiencedDevs (short form)

**Title:** I built a diff-only mutation tester to catch AI-written tests that check nothing

Same body as above, trimmed to the first three paragraphs plus the repo link.

## Channel 3: LinkedIn (portfolio angle)

Coverage tells you a line ran. It does not tell you a test would fail if the line were wrong. I built killdiff to answer the second question for the exact lines a pull request changes, in seconds, across four languages. Open source, MIT: https://github.com/flipcyde101/killdiff

## Before posting

- Merge the release-polish PR so the README quick start matches the post.
- Confirm `npx killdiff --demo` works from a clean machine against the published npm version.
- Be available for a few hours after posting to answer comments.
