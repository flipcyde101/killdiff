import { describe, it, expect } from "vitest";
import { formatMarkdownReport, formatSarifReport, formatTerminalReport } from "../src/report/format.js";
import type { MutationReport } from "../src/types.js";

const sampleReport: MutationReport = {
  range: "main...HEAD",
  testCmd: "vitest run",
  baselineMs: 420,
  durationMs: 3_120,
  totalMutants: 4,
  killed: 2,
  survived: 2,
  timedOut: 0,
  mutationScore: 50,
  results: [
    {
      mutant: { id: 1, filePath: "src/auth.ts", line: 12, col: 10, operator: "BOUNDARY", original: ">=", replacement: ">", lineText: "if (age >= 18) return true;", mutatedLineText: "if (age > 18) return true;" },
      status: "SURVIVED",
      durationMs: 380,
    },
    {
      mutant: { id: 2, filePath: "src/auth.ts", line: 14, col: 7, operator: "BOOLEAN", original: "true", replacement: "false", lineText: "return true;", mutatedLineText: "return false;" },
      status: "KILLED",
      durationMs: 390,
    },
  ],
};

describe("report formatters (terminal, Markdown PR, SARIF 2.1.0)", () => {
  it("does not describe an empty or timeout-only run as fully killed", () => {
    const empty = { ...sampleReport, totalMutants: 0, killed: 0, survived: 0, timedOut: 0, mutationScore: null, results: [] };
    const timeout = { ...empty, totalMutants: 1, timedOut: 1 };
    const partial = { ...empty, totalMutants: 2, killed: 1, timedOut: 1 };
    for (const report of [empty, timeout, partial]) {
      const terminal = formatTerminalReport(report);
      const markdown = formatMarkdownReport(report);
      expect(terminal).not.toMatch(/100%|all diff mutants killed/i);
      expect(markdown).not.toMatch(/100%|all diff mutants were killed/i);
      expect(terminal).toMatch(/not measured/i);
      expect(markdown).toMatch(/not measured/i);
    }
    expect(formatTerminalReport(timeout)).toMatch(/timeout/i);
    expect(formatMarkdownReport(timeout)).toMatch(/timeout/i);
    const emptySarif = JSON.parse(formatSarifReport(empty));
    expect(emptySarif.runs[0].invocations[0].toolExecutionNotifications[0].message.text).toMatch(/not measured/i);
    expect(emptySarif.runs[0].invocations[0].executionSuccessful).toBe(true);
    const allKilled = { ...empty, totalMutants: 2, killed: 2, mutationScore: 100 };
    expect(formatTerminalReport(allKilled)).toContain("100%");
    expect(formatTerminalReport(allKilled)).not.toMatch(/not measured|inconclusive/i);
    expect(formatMarkdownReport(allKilled)).toContain("All diff mutants were killed");
    expect(formatMarkdownReport(allKilled)).not.toMatch(/not measured|inconclusive/i);
  });

  it("formats terminal, Markdown, and valid SARIF 2.1.0 outputs cleanly", () => {
    const term = formatTerminalReport(sampleReport);
    expect(term).toContain("50%");
    expect(term).toContain("SURVIVED");
    expect(term).toContain("src/auth.ts:12");

    const md = formatMarkdownReport(sampleReport);
    expect(md).toContain("(50%)");
    expect(md).toContain("| File | Line |");
    expect(md).toContain("`>=` -> `>`");

    const sarif = JSON.parse(formatSarifReport(sampleReport));
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs[0].invocations).toBeUndefined();
    expect(sarif.runs[0].results).toHaveLength(1);
    expect(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri).toBe("src/auth.ts");
  });
});
