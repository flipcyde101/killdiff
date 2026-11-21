export type SourceLanguage = "js" | "py" | "go" | "rs";

export function detectLanguage(filePath: string): SourceLanguage {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".py")) return "py";
  if (lower.endsWith(".go")) return "go";
  if (lower.endsWith(".rs")) return "rs";
  return "js";
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "yield",
  "await",
  "in",
  "of",
  "else",
  "do",
  "delete",
  "new",
]);

function canStartJsRegex(source: string, idx: number): boolean {
  let j = idx - 1;
  while (j >= 0 && (source[j] === " " || source[j] === "\t")) j--;
  if (j < 0) return true;
  const prev = source[j];
  if ("=([{,;:!&|?~+-*%^<>\n\r".includes(prev)) return true;
  if (/[A-Za-z0-9_$]/.test(prev)) {
    let k = j;
    while (k >= 0 && /[A-Za-z0-9_$]/.test(source[k])) k--;
    const word = source.slice(k + 1, j + 1);
    return REGEX_PRECEDING_KEYWORDS.has(word);
  }
  return false;
}

/**
 * Matches a Rust char literal starting at `idx` (e.g. `'a'`, `'"'`, `'\''`, `'\n'`, `'\x7f'`, `'\u{1F600}'`)
 * without mistaking Rust lifetime annotations like `'a` or `'static` for char literals.
 * Returns the index right AFTER the closing `'`, or -1 if not a char literal.
 */
function matchRustCharLiteralEnd(source: string, idx: number): number {
  if (source[idx] !== "'") return -1;
  const next = source[idx + 1];
  if (!next || next === "\n" || next === "\r") return -1;
  if (next === "\\") {
    // Escaped char literal: '\n', '\'', '\"', '\x7f', '\u{...}'
    let k = idx + 2;
    if (k >= source.length) return -1;
    if (source[k] === "u" && source[k + 1] === "{") {
      k += 2;
      while (k < source.length && /[0-9a-fA-F_]/.test(source[k])) k++;
      if (source[k] === "}" && source[k + 1] === "'") return k + 2;
      return -1;
    }
    if (source[k] === "x") {
      if (/[0-9a-fA-F]{2}/.test(source.slice(k + 1, k + 3)) && source[k + 3] === "'") {
        return k + 4;
      }
      return -1;
    }
    if (source[k + 1] === "'") return k + 2;
    return -1;
  }
  // Single non-quote character followed immediately by `'`
  if (next !== "'" && source[idx + 2] === "'") {
    return idx + 3;
  }
  return -1;
}

/**
 * Returns a boolean mask aligned 1:1 with `source` characters where `1` means
 * executable code (NOT inside strings, regex literals, char literals, or comments).
 */
export function buildExecutableCodeMask(source: string, lang: SourceLanguage): Uint8Array {
  const mask = new Uint8Array(source.length);
  let i = 0;
  let state:
    | "code"
    | "squote"
    | "dquote"
    | "btick"
    | "pytriple_s"
    | "pytriple_d"
    | "line_comment"
    | "block_comment" = "code";
  const templateExprDepths: number[] = [];

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1] ?? "";
    const tri = source.slice(i, i + 3);

    if (state === "code") {
      if (lang === "py" && ch === "#") {
        state = "line_comment";
        i++;
        continue;
      }
      if (lang !== "py" && ch === "/" && next === "/") {
        state = "line_comment";
        i += 2;
        continue;
      }
      if (lang !== "py" && ch === "/" && next === "*") {
        state = "block_comment";
        i += 2;
        continue;
      }
      if (lang === "js" && ch === "/" && next !== "/" && next !== "*" && canStartJsRegex(source, i)) {
        // Scan JS/TS regex literal on same line
        let k = i + 1;
        let inClass = false;
        let closed = false;
        while (k < source.length && source[k] !== "\n" && source[k] !== "\r") {
          const rc = source[k];
          if (rc === "\\") {
            k += 2;
            continue;
          }
          if (rc === "[") {
            inClass = true;
          } else if (rc === "]") {
            inClass = false;
          } else if (rc === "/" && !inClass) {
            closed = true;
            k++;
            while (k < source.length && /[a-z]/i.test(source[k])) k++;
            break;
          }
          k++;
        }
        if (closed) {
          i = k;
          continue;
        }
      }
      if (lang === "py" && tri === '"""') {
        state = "pytriple_d";
        i += 3;
        continue;
      }
      if (lang === "py" && tri === "'''") {
        state = "pytriple_s";
        i += 3;
        continue;
      }
      if (ch === '"') {
        state = "dquote";
        i++;
        continue;
      }
      if (ch === "'") {
        if (lang === "rs") {
          const charEnd = matchRustCharLiteralEnd(source, i);
          if (charEnd !== -1) {
            i = charEnd;
            continue;
          }
          // Otherwise it's a Rust lifetime annotation like `'a`: keep as code
          mask[i] = 1;
          i++;
          continue;
        }
        state = "squote";
        i++;
        continue;
      }
      if (ch === "`" && (lang === "js" || lang === "go")) {
        state = "btick";
        i++;
        continue;
      }
      if (lang === "js" && templateExprDepths.length > 0) {
        if (ch === "{") {
          templateExprDepths[templateExprDepths.length - 1]++;
        } else if (ch === "}") {
          templateExprDepths[templateExprDepths.length - 1]--;
          mask[i] = 1;
          i++;
          if (templateExprDepths[templateExprDepths.length - 1] === 0) {
            templateExprDepths.pop();
            state = "btick";
          }
          continue;
        }
      }
      mask[i] = 1;
      i++;
      continue;
    }

    if (state === "line_comment") {
      if (ch === "\n") {
        mask[i] = 1;
        state = "code";
      }
      i++;
      continue;
    }

    if (state === "block_comment") {
      if (ch === "*" && next === "/") {
        state = "code";
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    if (state === "pytriple_d") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (tri === '"""') {
        state = "code";
        i += 3;
      } else {
        i++;
      }
      continue;
    }

    if (state === "pytriple_s") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (tri === "'''") {
        state = "code";
        i += 3;
      } else {
        i++;
      }
      continue;
    }

    if (state === "dquote") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') state = "code";
      i++;
      continue;
    }

    if (state === "squote") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "'") state = "code";
      i++;
      continue;
    }

    if (state === "btick") {
      if (lang === "js" && ch === "\\") {
        i += 2;
        continue;
      }
      if (lang === "js" && ch === "$" && next === "{") {
        templateExprDepths.push(1);
        mask[i] = 1;
        mask[i + 1] = 1;
        i += 2;
        state = "code";
        continue;
      }
      if (ch === "`") state = "code";
      i++;
    }
  }

  return mask;
}
