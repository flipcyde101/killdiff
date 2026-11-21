import type { Mutant, MutationOperatorKind } from "../types.js";
import { buildExecutableCodeMask, detectLanguage, type SourceLanguage } from "./lexer.js";

interface OperatorRule {
  operator: MutationOperatorKind;
  pattern: RegExp;
  replacement: string;
  langs?: SourceLanguage[];
}

const SKIP_LINE_RE = /^\s*(?:import\b|export\s+(?:type|interface)\b|from\s+\S+\s+import\b|type\s+\w+\s*=|interface\s+\w+|package\s+\w+|use\s+\S+;|#include\b)/;

const OPERATOR_RULES: OperatorRule[] = [
  // Boundary shifts
  { operator: "BOUNDARY", pattern: />=/g, replacement: ">" },
  { operator: "BOUNDARY", pattern: /<=/g, replacement: "<" },
  { operator: "BOUNDARY", pattern: /(?<![=<>!-])>(?!=|>)/g, replacement: ">=" },
  { operator: "BOUNDARY", pattern: /(?<![=<>!-])<(?!=|<)/g, replacement: "<=" },
  // Equality inversions
  { operator: "EQUALITY", pattern: /===/g, replacement: "!==", langs: ["js"] },
  { operator: "EQUALITY", pattern: /!==/g, replacement: "===", langs: ["js"] },
  { operator: "EQUALITY", pattern: /(?<![=!<>])==(?!=)/g, replacement: "!=" },
  { operator: "EQUALITY", pattern: /!=(?!=)/g, replacement: "==" },
  // Logical inversions
  { operator: "LOGICAL", pattern: /&&/g, replacement: "||", langs: ["js", "go", "rs"] },
  { operator: "LOGICAL", pattern: /\|\|/g, replacement: "&&", langs: ["js", "go", "rs"] },
  { operator: "LOGICAL", pattern: /\band\b/g, replacement: "or", langs: ["py"] },
  { operator: "LOGICAL", pattern: /\bor\b/g, replacement: "and", langs: ["py"] },
  // Boolean flips
  { operator: "BOOLEAN", pattern: /\btrue\b/g, replacement: "false", langs: ["js", "go", "rs"] },
  { operator: "BOOLEAN", pattern: /\bfalse\b/g, replacement: "true", langs: ["js", "go", "rs"] },
  { operator: "BOOLEAN", pattern: /\bTrue\b/g, replacement: "False", langs: ["py"] },
  { operator: "BOOLEAN", pattern: /\bFalse\b/g, replacement: "True", langs: ["py"] },
  // Arithmetic flips (strictly spaced binary + / - to avoid unary/string-concat noise)
  { operator: "ARITHMETIC", pattern: /(?<=\s)\+(?=\s)/g, replacement: "-" },
  { operator: "ARITHMETIC", pattern: /(?<=\s)-(?=\s)/g, replacement: "+" },
];

export function generateMutantsForFile(
  filePath: string,
  source: string,
  changedLines: Set<number>,
  startId = 1
): Mutant[] {
  if (changedLines.size === 0) return [];
  const lang = detectLanguage(filePath);
  const mask = buildExecutableCodeMask(source, lang);
  const lines = source.split("\n");
  const mutants: Mutant[] = [];
  let nextId = startId;

  let offset = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const rawLine = lines[idx];
    const lineStart = offset;
    offset += rawLine.length + 1; // +1 for '\n'

    if (!changedLines.has(lineNo)) continue;
    if (!rawLine.trim() || SKIP_LINE_RE.test(rawLine)) continue;
    // Avoid mutating JS/TS arrow `=>` as `>` or generic type params `<T>`
    const cleanLine = rawLine.replace(/\r$/, "");

    for (const rule of OPERATOR_RULES) {
      if (rule.langs && !rule.langs.includes(lang)) continue;
      rule.pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.pattern.exec(cleanLine)) !== null) {
        const col = match.index;
        const matched = match[0];

        // Skip JS/TS arrow function `=>`
        if (matched === ">" && col > 0 && cleanLine[col - 1] === "=") continue;
        // Skip generic type annotations like `Array<string>` or `Promise<void>`
        if ((matched === "<" || matched === ">") && /[A-Za-z0-9_]<[A-Za-z0-9_,\s\[\]|]+>/.test(cleanLine.slice(Math.max(0, col - 12), col + 20))) {
          continue;
        }

        // Ensure every matched character lies in executable code (not string/comment)
        let allCode = true;
        for (let k = 0; k < matched.length; k++) {
          if (mask[lineStart + col + k] !== 1) {
            allCode = false;
            break;
          }
        }
        if (!allCode) continue;

        const mutatedLine =
          cleanLine.slice(0, col) + rule.replacement + cleanLine.slice(col + matched.length);
        if (mutatedLine === cleanLine) continue;

        mutants.push({
          id: nextId++,
          filePath,
          line: lineNo,
          operator: rule.operator,
          original: matched,
          replacement: rule.replacement,
          lineText: cleanLine.trim(),
          mutatedLineText: mutatedLine.trim(),
        });
      }
    }
  }

  return mutants;
}
