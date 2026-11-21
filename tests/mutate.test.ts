import { describe, it, expect } from "vitest";
import { generateMutantsForFile } from "../src/mutate/operators.js";

describe("comment/string-aware polyglot mutator (Review Focus #1)", () => {
  it("mutates boundary, equality, boolean, logical, arithmetic, and early returns ONLY on changed lines", () => {
    const source = [
      'import { foo } from "./foo";',
      "export function authorize(age: number, active: boolean) {",
      '  const msg = "age >= 18 && true === false"; // comment: if (x <= 0) return false;',
      "  /* block comment: a >= b && c !== d */",
      "  if (age >= 18 && active === true) {",
      "    return true;",
      "  }",
      "  return false;",
      "}",
    ].join("\n");

    const mutants = generateMutantsForFile("src/auth.ts", source, new Set([1, 3, 4, 5, 6]));

    // Must NEVER mutate import line (1), string/comment line (3), or block comment line (4)!
    expect(mutants.some((m) => m.line === 1)).toBe(false);
    expect(mutants.some((m) => m.line === 3)).toBe(false);
    expect(mutants.some((m) => m.line === 4)).toBe(false);

    // Must generate high-signal mutations on lines 5 and 6
    expect(mutants.some((m) => m.line === 5 && m.original === ">=" && m.replacement === ">")).toBe(true);
    expect(mutants.some((m) => m.line === 5 && m.original === "&&" && m.replacement === "||")).toBe(true);
    expect(mutants.some((m) => m.line === 5 && m.original === "===" && m.replacement === "!==")).toBe(true);
    expect(mutants.some((m) => m.line === 6 && m.original === "true" && m.replacement === "false")).toBe(true);
  });

  it("supports Python (# comments, and/or, True/False) cleanly", () => {
    const pySource = [
      "# if x >= 10 and True:",
      "def is_eligible(score, verified):",
      '    label = "score >= 50 and True"',
      "    if score >= 50 and verified:",
      "        return True",
      "    return False",
    ].join("\n");

    const mutants = generateMutantsForFile("app/billing.py", pySource, new Set([1, 3, 4, 5]));
    expect(mutants.some((m) => m.line === 1 || m.line === 3)).toBe(false);
    expect(mutants.some((m) => m.line === 4 && m.original === ">=" && m.replacement === ">")).toBe(true);
    expect(mutants.some((m) => m.line === 4 && m.original === "and" && m.replacement === "or")).toBe(true);
    expect(mutants.some((m) => m.line === 5 && m.original === "True" && m.replacement === "False")).toBe(true);
  });
});
