import { describe, it, expect } from "vitest";
import { parseUnifiedZeroDiff, isTestOrNonSourceFile } from "../src/git/diff.js";

describe("git diff parser & test-file filter (Review Focus #1)", () => {
  it("parses git diff --unified=0 added/changed line spans accurately", () => {
    const rawDiff = `diff --git a/src/auth.ts b/src/auth.ts
index 1111111..2222222 100644
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -10,0 +11,3 @@
+export function canAccess(age: number, isAdmin: boolean) {
+  if (age >= 18 && !isAdmin) return true;
+  return false;
@@ -30,1 +34 @@
-  return x > 0;
+  return x >= 0;
diff --git a/tests/auth.test.ts b/tests/auth.test.ts
--- a/tests/auth.test.ts
+++ b/tests/auth.test.ts
@@ -1,0 +2,4 @@
+expect(true).toBe(true);
`;
    const hunks = parseUnifiedZeroDiff(rawDiff);
    expect(hunks).toHaveLength(1);
    expect(hunks[0].filePath).toBe("src/auth.ts");
    expect([...hunks[0].changedLines].sort((a, b) => a - b)).toEqual([11, 12, 13, 34]);
  });

  it("excludes test files, lockfiles, markdown, and JSON configs", () => {
    expect(isTestOrNonSourceFile("tests/auth.test.ts")).toBe(true);
    expect(isTestOrNonSourceFile("src/foo.spec.tsx")).toBe(true);
    expect(isTestOrNonSourceFile("test_billing.py")).toBe(true);
    expect(isTestOrNonSourceFile("pkg/store_test.go")).toBe(true);
    expect(isTestOrNonSourceFile("README.md")).toBe(true);
    expect(isTestOrNonSourceFile("src/auth.ts")).toBe(false);
    expect(isTestOrNonSourceFile("app/pricing.py")).toBe(false);
    expect(isTestOrNonSourceFile("cmd/server.go")).toBe(false);
    expect(isTestOrNonSourceFile("src/lib.rs")).toBe(false);
  });
});
