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
  it("formats terminal, Markdown, and valid SARIF 2.1.0 outputs cleanly", () => {
    const term = formatTerminalReport(sampleReport);
    expect(term).toContain("50%");
    expect(term).toContain("SURVIVED");
    expect(term).toContain("src/auth.ts:12");

    const md = formatMarkdownReport(sampleReport);
    expect(md).toContain("| File | Line |");
    expect(md).toContain("`>=` -> `>`");

    const sarif = JSON.parse(formatSarifReport(sampleReport));
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs[0].results).toHaveLength(1);
    expect(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri).toBe("src/auth.ts");
  });
});
