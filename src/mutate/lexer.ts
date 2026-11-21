export type SourceLanguage = "js" | "py" | "go" | "rs";

export function detectLanguage(filePath: string): SourceLanguage {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".py")) return "py";
  if (lower.endsWith(".go")) return "go";
  if (lower.endsWith(".rs")) return "rs";
  return "js";
}

/**
 * Returns a boolean mask aligned 1:1 with `source` characters where `true` means
 * executable code (NOT inside single/double/backtick strings or line/block comments).
 */
export function buildExecutableCodeMask(source: string, lang: SourceLanguage): Uint8Array {
  const mask = new Uint8Array(source.length);
  let i = 0;
  let state: "code" | "squote" | "dquote" | "btick" | "pytriple_s" | "pytriple_d" | "line_comment" | "block_comment" = "code";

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
      if (ch === "'" && lang !== "rs") {
        // Avoid Rust lifetime annotations like `'a` being mistaken for char literals
        state = "squote";
        i++;
        continue;
      }
      if (ch === "`" && (lang === "js" || lang === "go")) {
        state = "btick";
        i++;
        continue;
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
      if (tri === '"""') {
        state = "code";
        i += 3;
      } else {
        i++;
      }
      continue;
    }

    if (state === "pytriple_s") {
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
      if (ch === "`") state = "code";
      i++;
    }
  }

  return mask;
}
