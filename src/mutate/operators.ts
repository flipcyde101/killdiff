import type { Mutant, MutationOperatorKind } from "../types.js";
import { buildExecutableCodeMask, detectLanguage, type SourceLanguage } from "./lexer.js";

interface OperatorRule {
  operator: MutationOperatorKind;
  pattern: RegExp;
  replacement: string;
  langs?: SourceLanguage[];
}

const SKIP_LINE_RE =
  /^\s*(?:import\b|export\s+(?:type|interface)\b|from\s+\S+\s+import\b|type\s+\w+\s*=|interface\s+\w+|package\s+\w+|use\s+\S+;|#include\b)/;

const OPERATOR_RULES: OperatorRule[] = [
  // Boundary shifts
  { operator: "BOUNDARY", pattern: />=/g, replacement: ">" },
  { operator: "BOUNDARY", pattern: /<=/g, replacement: "<" },
  { operator: "BOUNDARY", pattern: /(?<![=<>!-])>(?!=|>)/g, replacement: ">=" },
  { operator: "BOUNDARY", pattern: /(?<![=<>!-])<(?!=|<|-)/g, replacement: "<=" },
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

function isAngleBracketGenericOrJsx(line: string, col: number, matched: string): boolean {
  if (matched !== "<" && matched !== ">") return false;
  // TSX/JSX tag: `<Component`, `</div>`, `<Foo />`
  if (matched === "<" && /^<\/?[A-Za-z][A-Za-z0-9._-]*(?=[\s/>]|$)/.test(line.slice(col))) {
    // Distinguish `a<10` (digit after `<`) and `a < b` (space after `<`) from JSX `<div` (space/start/(/return before `<` and identifier immediately after)
    const before = col > 0 ? line[col - 1] : "";
    if (!before || /[\s(=,:?{[\n]/.test(before)) {
      return true;
    }
  }
  if (matched === ">") {
    // Closing `/>` or `</Tag>` or `<Tag ...>`
    if (col > 0 && line[col - 1] === "/") return true;
    const beforeSlice = line.slice(0, col + 1);
    if (/<\/[A-Za-z][A-Za-z0-9._-]*>$/.test(beforeSlice)) return true;
  }

  // Generic type parameters like `Array<string>`, `Map<string, number>`, `fn f<'a>()`, `Array<{ id: number }>`
  // Find enclosing `<...>` span starting right after an identifier (`Ident<...>`) and ensure the interior
  // does NOT contain logical/comparison/statement operators (`||`, `&&`, `;`, `==`, `!=`).
  if (matched === "<") {
    if (col > 0 && /[A-Za-z0-9_$\])]/.test(line[col - 1])) {
      // Ensure not a plain comparison like `a<10` (digits immediately after `<`)
      const after = line.slice(col + 1);
      const closeIdx = after.indexOf(">");
      if (closeIdx > 0) {
        const inner = after.slice(0, closeIdx);
        if (!/^\s*\d/.test(inner) && !/(?:\|\||&&|;|==|!=)/.test(inner)) {
          return true;
        }
      }
    }
  } else if (matched === ">") {
    const before = line.slice(0, col);
    const openIdx = before.lastIndexOf("<");
    if (openIdx > 0 && /[A-Za-z0-9_$\])]/.test(before[openIdx - 1])) {
      const inner = before.slice(openIdx + 1);
      if (inner.length > 0 && !/^\s*\d/.test(inner) && !/(?:\|\||&&|;|==|!=)/.test(inner)) {
        return true;
      }
    }
  }

  return false;
}

function countExecutableBraces(line: string, lineStart: number, mask: Uint8Array): { open: number; close: number } {
  let open = 0;
  let close = 0;
  for (let i = 0; i < line.length; i++) {
    if (mask[lineStart + i] !== 1) continue;
    if (line[i] === "{") open++;
    else if (line[i] === "}") close++;
  }
  return { open, close };
}

export function generateMutantsForFile(
  filePath: string,
  source: string,
  changedLines: Set<number>,
  startId = 1
): Mutant[] {
  if (changedLines.size === 0) return [];
  const lang = detectLanguage(filePath);
  const isTs = /\.m?tsx?$|\.cts$/i.test(filePath);
  const mask = buildExecutableCodeMask(source, lang);
  const lines = source.split("\n");
  const mutants: Mutant[] = [];
  let nextId = startId;

  // Track skipped multi-line blocks: TS `interface`/`type` object blocks and Rust `#[cfg(test)]` modules
  let tsTypeBraceDepth = 0;
  let rustCfgTestPending = false;
  let rustCfgTestDepth = 0;

  let offset = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const rawLine = lines[idx];
    const lineStart = offset;
    offset += rawLine.length + 1; // +1 for '\n'
    const cleanLine = rawLine.replace(/\r$/, "");
    const braces = countExecutableBraces(cleanLine, lineStart, mask);

    // Update multi-line TS interface/type block tracking
    let skipDueToBlock = false;
    if (isTs) {
      if (tsTypeBraceDepth > 0) {
        skipDueToBlock = true;
        tsTypeBraceDepth = Math.max(0, tsTypeBraceDepth + braces.open - braces.close);
      } else if (/^\s*(?:export\s+)?(?:interface\s+\w+|type\s+\w+\s*=)/.test(cleanLine)) {
        skipDueToBlock = true;
        if (braces.open > braces.close) {
          tsTypeBraceDepth = braces.open - braces.close;
        }
      }
    }

    // Update Rust `#[cfg(test)]` block tracking
    if (lang === "rs") {
      if (rustCfgTestDepth > 0) {
        skipDueToBlock = true;
        rustCfgTestDepth = Math.max(0, rustCfgTestDepth + braces.open - braces.close);
      } else if (rustCfgTestPending) {
        skipDueToBlock = true;
        if (braces.open > 0) {
          rustCfgTestDepth = Math.max(0, braces.open - braces.close);
          rustCfgTestPending = false;
        } else if (cleanLine.trim().endsWith(";")) {
          rustCfgTestPending = false;
        }
      } else if (/^\s*#\[cfg\(test\)\]/.test(cleanLine)) {
        skipDueToBlock = true;
        if (braces.open > braces.close) {
          rustCfgTestDepth = braces.open - braces.close;
        } else {
          rustCfgTestPending = true;
        }
      }
    }

    if (skipDueToBlock) continue;
    if (!changedLines.has(lineNo)) continue;
    if (!cleanLine.trim() || SKIP_LINE_RE.test(cleanLine)) continue;

    for (const rule of OPERATOR_RULES) {
      if (rule.langs && !rule.langs.includes(lang)) continue;
      rule.pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.pattern.exec(cleanLine)) !== null) {
        const col = match.index;
        const matched = match[0];

        // Skip JS/TS arrow function `=>`
        if (matched === ">" && col > 0 && cleanLine[col - 1] === "=") continue;
        // Skip generic type parameters and JSX/TSX tags
        if (isAngleBracketGenericOrJsx(cleanLine, col, matched)) continue;

        // Ensure every matched character lies in executable code (not string/comment/regex)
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
          col,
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
