import type { MutationReport } from "../types.js";

export function formatTerminalReport(report: MutationReport): string {
  const lines: string[] = [
    `killdiff · range: ${report.range} · ${report.totalMutants} mutant(s) · ${(report.durationMs / 1000).toFixed(2)}s`,
    `Score: ${report.mutationScore}% (${report.killed} killed, ${report.survived} survived, ${report.timedOut} timeout)`,
  ];

  const survivors = report.results.filter((r) => r.status === "SURVIVED");
  if (survivors.length === 0) {
    lines.push("  ✓ All diff mutants killed.");
    return lines.join("\n");
  }

  lines.push("  Surviving mutants (tests did not fail when logic broke):");
  for (const s of survivors) {
    const m = s.mutant;
    lines.push(
      `    • SURVIVED [${m.operator}] ${m.filePath}:${m.line} (${m.original} -> ${m.replacement}) | ${m.lineText}`
    );
  }
  return lines.join("\n");
}

export function formatMarkdownReport(report: MutationReport): string {
  const survivors = report.results.filter((r) => r.status === "SURVIVED");
  const lines: string[] = [
    `### killdiff Mutation Report (${report.mutationScore}%)`,
    "",
    `- **Range:** \`${report.range}\``,
    `- **Mutants:** ${report.killed}/${report.totalMutants} killed (${report.survived} survived, ${report.timedOut} timeout) in ${(report.durationMs / 1000).toFixed(2)}s`,
    "",
  ];

  if (survivors.length === 0) {
    lines.push("All diff mutants were killed by the test suite.");
    return lines.join("\n");
  }

  lines.push("| File | Line | Operator | Mutation | Original Line |");
  lines.push("|---|---:|---|---|---|");
  for (const s of survivors) {
    const m = s.mutant;
    const escaped = m.lineText.replace(/\|/g, "\\|");
    lines.push(
      `| \`${m.filePath}\` | ${m.line} | ${m.operator} | \`${m.original}\` -> \`${m.replacement}\` | \`${escaped}\` |`
    );
  }
  return lines.join("\n");
}

export function formatSarifReport(report: MutationReport): string {
  const survivors = report.results.filter((r) => r.status === "SURVIVED");
  const sarif = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "killdiff",
            version: "0.1.0",
            informationUri: "https://github.com/flipcyde101/killdiff",
            rules: [
              {
                id: "KILLDIFF_SURVIVED_MUTANT",
                shortDescription: { text: "Surviving diff mutant indicates weak or missing test assertion." },
              },
            ],
          },
        },
        results: survivors.map((s) => ({
          ruleId: "KILLDIFF_SURVIVED_MUTANT",
          level: "warning",
          message: {
            text: `Mutant survived (${s.mutant.operator}: ${s.mutant.original} -> ${s.mutant.replacement}) without failing tests.`,
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: s.mutant.filePath },
                region: { startLine: s.mutant.line },
              },
            },
          ],
        })),
      },
    ],
  };
  return JSON.stringify(sarif, null, 2);
}
