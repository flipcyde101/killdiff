import { describe, it, expect } from "vitest";
import { PassThrough } from "node:stream";
import { startMcpStdioServer } from "../src/mcp/server.js";

describe("killdiff stdio MCP server (Review Focus #5)", () => {
  it("handles initialize, tools/list, verify_diff_tests, and rejects malformed JSON-RPC with -32600", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: Record<string, unknown>[] = [];
    output.on("data", (chunk: Buffer) => {
      for (const l of chunk.toString("utf8").split("\n").filter(Boolean)) {
        lines.push(JSON.parse(l) as Record<string, unknown>);
      }
    });

    const stop = startMcpStdioServer({
      input,
      output,
      workspaceDir: process.cwd(),
      verifyFn: async () => ({
        range: "HEAD~1...HEAD",
        testCmd: "npm test",
        baselineMs: 300,
        durationMs: 1200,
        totalMutants: 3,
        killed: 2,
        survived: 1,
        timedOut: 0,
        mutationScore: 66.7,
        results: [
          {
            mutant: { id: 1, filePath: "src/auth.ts", line: 8, col: 6, operator: "BOUNDARY", original: ">=", replacement: ">", lineText: "if (x >= 1)", mutatedLineText: "if (x > 1)" },
            status: "SURVIVED",
            durationMs: 250,
          },
        ],
      }),
    });

    try {
      input.write("null\n");
      input.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n');
      input.write('{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n');
      input.write('{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"verify_diff_tests","arguments":{"range":"HEAD~1...HEAD"}}}\n');
      await new Promise((r) => setTimeout(r, 100));

      expect(lines.some((m) => (m.error as { code?: number } | undefined)?.code === -32600)).toBe(true);
      const list = lines.find((m) => m.id === 2);
      expect(((list?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name)).toEqual(["verify_diff_tests"]);
      const call = lines.find((m) => m.id === 3);
      const text = ((call?.result as { content?: Array<{ text: string }> })?.content ?? [])[0]?.text ?? "";
      expect(JSON.parse(text).survived).toBe(1);
    } finally {
      stop();
    }
  });
});
