import type { MutationReport } from "../types.js";

function mdCodeSpan(text: string, escapeTablePipe = false): string {
  const safe = escapeTablePipe ? text.replace(/\|/g, "\\|") : text;
  const runs = safe.match(/`+/g);
  const maxRun = runs ? Math.max(...runs.map((r) => r.length)) : 0;
  const fence = "`".repeat(maxRun + 1);
  const needsPad = safe.startsWith("`") || safe.endsWith("`");
  return needsPad ? `${fence} ${safe} ${fence}` : `${fence}${safe}${fence}`;
}

export function formatTerminalReport(report: MutationReport): string {
  const score = report.mutationScore === null ? "not measured" : `${report.mutationScore}%`;
  const lines: string[] = [
    `killdiff · range: ${report.range} · ${report.totalMutants} mutant(s) · ${(report.durationMs / 1000).toFixed(2)}s`,
    `Score: ${score} (${report.killed} killed, ${report.survived} survived, ${report.timedOut} timeout)`,
  ];

  const survivors = report.results.filter((r) => r.status === "SURVIVED");
  if (report.totalMutants === 0) {
    lines.push("  No mutants were generated or selected; mutation coverage was not measured.");
    return lines.join("\n");
  }
  if (report.timedOut > 0) {
    lines.push("  Timed-out mutants are inconclusive; the overall score was not measured.");
  }
  if (survivors.length === 0) {
    if (report.timedOut === 0) lines.push("  ✓ All diff mutants killed.");
    return lines.join("\n");
  }

  lines.push("  Surviving mutants (tests did not fail; review whether behavior changed):");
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
  const score = report.mutationScore === null ? "not measured" : `${report.mutationScore}%`;
  const lines: string[] = [
    `### killdiff Mutation Report (${score})`,
    "",
    `- **Range:** ${mdCodeSpan(report.range)}`,
    `- **Mutants:** ${report.killed}/${report.totalMutants} killed (${report.survived} survived, ${report.timedOut} timeout) in ${(report.durationMs / 1000).toFixed(2)}s`,
    "",
  ];

  if (report.totalMutants === 0) {
    lines.push("No mutants were generated or selected; mutation coverage was not measured.");
    return lines.join("\n");
  }
  if (report.timedOut > 0) {
    lines.push("Timed-out mutants are inconclusive; the overall score was not measured.", "");
  }
  if (survivors.length === 0) {
    if (report.timedOut === 0) lines.push("All diff mutants were killed by the test suite.");
    return lines.join("\n");
  }

  lines.push("| File | Line | Operator | Mutation | Original Line |");
  lines.push("|---|---:|---|---|---|");
  for (const s of survivors) {
    const m = s.mutant;
    lines.push(
      `| ${mdCodeSpan(m.filePath, true)} | ${m.line} | ${m.operator} | ${mdCodeSpan(m.original, true)} -> ${mdCodeSpan(m.replacement, true)} | ${mdCodeSpan(m.lineText, true)} |`
    );
  }
  return lines.join("\n");
}

export function formatSarifReport(report: MutationReport): string {
  const survivors = report.results.filter((r) => r.status === "SURVIVED");
  const incomplete = report.totalMutants === 0
    ? "No mutants were generated or selected; mutation coverage was not measured."
    : report.timedOut > 0
      ? "Some mutants timed out; the overall mutation score was not measured."
      : null;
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
                shortDescription: { text: "Surviving diff mutant may indicate a weak or missing test assertion; review for equivalence." },
              },
            ],
          },
        },
        invocations: incomplete ? [{
          executionSuccessful: true,
          toolExecutionNotifications: [{ level: "warning", message: { text: incomplete } }],
        }] : undefined,
        properties: {
          totalMutants: report.totalMutants,
          killed: report.killed,
          survived: report.survived,
          timedOut: report.timedOut,
          mutationScore: report.mutationScore,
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
                region: { startLine: s.mutant.line, startColumn: s.mutant.col + 1 },
              },
            },
          ],
        })),
      },
    ],
  };
  return JSON.stringify(sarif, null, 2);
}
