# Killdiff and honest-ci on the same pull request

On November 28, 2026, I ran Killdiff 0.1.0 and honest-ci 0.1.2 against [kvdiff PR #6](https://github.com/flipcyde101/kvdiff/pull/6). The change preserves an inherited provider destination when a client runs through the proxy. Its four changed files include implementation and regression tests.

The PR base was [`dd2ac01fe2c6caff26c12fff18a996434d8b1f20`](https://github.com/flipcyde101/kvdiff/tree/dd2ac01fe2c6caff26c12fff18a996434d8b1f20). Its head was [`e28b75e4f610016335b0f99c7136bfdee43b71ee`](https://github.com/flipcyde101/kvdiff/tree/e28b75e4f610016335b0f99c7136bfdee43b71ee). [See the PR diff](https://github.com/flipcyde101/kvdiff/pull/6/files). Both tools used that base and head. The SHA-256 of `git diff --no-ext-diff --binary BASE HEAD` in the experiment checkout was `92d187919094651da01c7cf59217c8b273c373df09ecba97de21d678305a18cc`. Diff bytes can vary with Git version or configuration, so the commit IDs are the primary identifiers.

## Results on the original PR

| Check | Observed result | Scope |
| --- | --- | --- |
| Project test suite | 50 of 50 tests passed after the CLI build | All 11 Vitest files at the PR head |
| Killdiff | 10 of 12 mutants killed, 2 survived, 0 timed out | Mutations to changed implementation lines, full test suite, cap of 15, two workers |
| honest-ci | Five integrity rules checked, zero findings, review gate passed | Local diff review with the stock 0.1.2 rules and policy |

The first test run failed its built-CLI smoke test because the fresh checkout had no `dist/cli.js`. After `npm run build:cli`, the full suite passed. The earlier setup failure was not counted as a mutation result.

Killdiff reused the head's prebuilt CLI bundle during each test run. The source-level tests exercised the mutated TypeScript, while the built-CLI smoke test used that unchanged bundle.

Honest-ci's `spec` gate was unavailable and its `regression` gate was disabled, as in its documented first-install workflow. No model, scanner or GitHub review-thread context was used. Its local `mergeable` outcome applies to the required review gate under that configuration. This was not a GitHub Actions check on the PR. The project tests were run separately.

### A caught mutation

Killdiff changed `env.OPENAI_BASE_URL || env.OPENAI_API_BASE` to use `&&` in [`src/cli.ts:115`](https://github.com/flipcyde101/kvdiff/blob/e28b75e4f610016335b0f99c7136bfdee43b71ee/src/cli.ts#L115). A separate replay of that same mutation with the existing launcher tests failed two assertions. The primary destination incorrectly became the alias, and the alias fallback became `undefined`. The unchanged launcher tests passed 11 of 11 before that replay and 9 of 11 after it. The `.example` addresses in the fixture were synthetic values, not network requests.

### The two survivors

1. Changing the default `isClientBase = false` to `true` at [`server.ts:76`](https://github.com/flipcyde101/kvdiff/blob/e28b75e4f610016335b0f99c7136bfdee43b71ee/src/proxy/server.ts#L76) survived. The only call in the PR head supplies the fourth argument explicitly, so this mutation appears equivalent for the current call path.
2. Changing `reqPath === "/v1"` to `reqPath !== "/v1"` at [`server.ts:84`](https://github.com/flipcyde101/kvdiff/blob/e28b75e4f610016335b0f99c7136bfdee43b71ee/src/proxy/server.ts#L84) survived. I replayed this mutation against an additional synthetic loopback request. With a client base ending in `/relay` and an incoming path of `/v1`, the original code forwarded to `/relay/`; the mutant forwarded to `/relay/v1`. The original passed the independent assertion and the mutant failed it. This demonstrates an untested boundary in this scenario. It does not establish that a real provider client sends this exact path or that the unmodified PR is faulty.

The 83.3% mutation score describes these 12 generated changes. It is not overall test coverage. A surviving mutation requires inspection and may be equivalent.

## Positive control for honest-ci

On a separate copy of the same PR head, I deliberately removed the existing `Fix #11: preserves explicit --port 4318 in wrap mode` test. That deletion was introduced for this experiment. It is not part of PR #6. The same honest-ci rules reported `I-01 deleted_test` at `tests/launcher.test.ts:100` on the base side and returned `awaiting_human`, exit code 3. The [exact control patch](2026-11-28-killdiff-honestci-evidence/delete-port-test.patch) is included. This shows that the review gate detected this particular test removal; it is not a measurement of the tool's recall across all possible weakening patterns.

## Evidence

- [Killdiff's full JSON output](2026-11-28-killdiff-honestci-evidence/killdiff.json) contains every mutation, location, status and duration from the second run. A separate Markdown run produced the same 10 caught, 2 survived and 0 timeout counts.
- [honest-ci review gate for the original PR](2026-11-28-killdiff-honestci-evidence/honest-ci-pr-gate.json) and [review gate for the intentional deletion](2026-11-28-killdiff-honestci-evidence/honest-ci-control-gate.json) contain the five rules, findings and verdicts. The local configuration path was replaced with `<scratch>` in these two JSON files.
- [Loopback probe](2026-11-28-killdiff-honestci-evidence/probe-route.ts) reproduces the `/v1` boundary observation. [Network guard](2026-11-28-killdiff-honestci-evidence/loopback-only.cjs) and [its check](2026-11-28-killdiff-honestci-evidence/guard-check.cjs) were used for Node test processes. They are process-level test aids, not operating-system network isolation.
- The installed Killdiff CLI's SHA-256 was `d6dcfaeb2e0d61be3192c03ee78eaad55a7aaf993fa067eca790ecb1453d92ae`. The `dist/cli.js` inside the public `killdiff@0.1.0` npm tarball matched that hash. The tarball SHA-256 was `bb09dd14c96b766530f845348d5a195aaa9220fbde639abc7a590aa26364bdc6`.

## Reproduce on Windows

Use a disposable checkout. This run used Node 24.19.0 and Python 3.14.6. The default honest-ci rules came from `honest-ci init --github`, and the local review command used those rules from a separate directory. honest-ci is [source-available under FCL-1.0-ALv2](https://github.com/ChrisShips/honest-ci/blob/main/LICENSE).

Set `$evidence` to the absolute path of this document's `2026-11-28-killdiff-honestci-evidence` folder. The example scratch path has no spaces so Node can load the guard through `NODE_OPTIONS`.

```powershell
$root = 'D:/scratch/killdiff-honestci-pr6'
$evidence = 'D:/path/to/2026-11-28-killdiff-honestci-evidence'
New-Item -ItemType Directory -Path $root, "$root/tmp", "$root/tools", "$root/config" -Force | Out-Null
git clone https://github.com/flipcyde101/kvdiff.git "$root/kvdiff"
git -C "$root/kvdiff" checkout --detach e28b75e4f610016335b0f99c7136bfdee43b71ee

$env:TEMP = "$root/tmp"
$env:TMP = "$root/tmp"
$env:TMPDIR = "$root/tmp"
$env:npm_config_cache = "$root/npm-cache"
Set-Location "$root/kvdiff"
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd install --prefix "$root/tools" --ignore-scripts --no-save --package-lock=false killdiff@0.1.0
python -m venv "$root/venv"
& "$root/venv/Scripts/python.exe" -m pip install honest-ci==0.1.2
& "$root/venv/Scripts/honest-ci.exe" init --github --workspace "$root/config"

Copy-Item "$evidence/loopback-only.cjs" "$root/loopback-only.cjs"
Copy-Item "$evidence/guard-check.cjs" "$root/guard-check.cjs"
$env:NODE_OPTIONS = "--require=$root/loopback-only.cjs"
node.exe "$root/guard-check.cjs"
npm.cmd run build:cli
npm.cmd test
& "$root/tools/node_modules/.bin/killdiff.cmd" `
  'dd2ac01fe2c6caff26c12fff18a996434d8b1f20..e28b75e4f610016335b0f99c7136bfdee43b71ee' `
  --cmd 'npm.cmd test' --max 15 --concurrency 2 --markdown

$env:HONEST_CI_RULES_PATH = "$root/config/honest-ci-rules.toml"
$env:HONEST_CI_POLICY_PATH = "$root/config/honest-ci-policy.toml"
$env:HONEST_CI_LEDGER_PATH = "$root/honest-output/ledger.sqlite3"
$env:HONEST_CI_ARTIFACTS_DIR = "$root/honest-output/artifacts"
$env:HONEST_CI_WORKSPACE_DIR = "$root/honest-output/workspaces"
$env:HONEST_CI_DISABLED_GATES = 'regression'
$env:HONEST_CI_FORGE = 'local'
$env:HONEST_CI_MODEL_PROVIDER = ''
$env:PYTHONUTF8 = '1'
& "$root/venv/Scripts/honest-ci.exe" verify --workspace "$root/kvdiff" `
  --base dd2ac01fe2c6caff26c12fff18a996434d8b1f20 `
  --head-sha e28b75e4f610016335b0f99c7136bfdee43b71ee `
  --repo flipcyde101/kvdiff --title 'PR 6: preserve inherited provider destinations' --author blucca
```

For the honest-ci control, run `git apply --unidiff-zero "$evidence/delete-port-test.patch"` in the disposable head checkout, then run the same `verify` command without `--head-sha` so its identifier reflects the altered working tree. Restore the checkout afterward.

For the boundary replay, copy `probe-route.ts` into the disposable checkout root and run `./node_modules/.bin/vite-node.cmd probe-route.ts`. Change the single `reqPath === "/v1"` comparison to `!==` in `src/proxy/server.ts`, then run the probe again. The original run should pass and the mutated run should show `/relay/v1` and fail the assertion. Restore the scratch checkout afterward.

For the caught-mutation replay, change `env.OPENAI_BASE_URL || env.OPENAI_API_BASE` to use `&&` in `src/cli.ts` and run `./node_modules/.bin/vitest.cmd run tests/launcher.test.ts`. Restore the scratch checkout afterward.
