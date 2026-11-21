import type { Readable, Writable } from "node:stream";
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getGitDiffHunks } from "../git/diff.js";
import { generateMutantsForFile } from "../mutate/operators.js";
import { detectTestCommand } from "../runner/detect.js";
import { runMutationSuite } from "../runner/sandbox.js";
import type { Mutant, MutationReport } from "../types.js";

export interface McpServerOptions {
  input?: Readable;
  output?: Writable;
  workspaceDir: string;
  verifyFn?: (args: { range?: string; testCmd?: string; maxMutants?: number; cwd?: string }) => Promise<MutationReport>;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOL_DEFINITIONS = [
  {
    name: "verify_diff_tests",
    description:
      "Run polyglot diff-only mutation testing on changed git lines to verify that unit tests actually fail when logic breaks (catches hollow AI-generated tests).",
    inputSchema: {
      type: "object",
      properties: {
        range: { type: "string", description: "Git diff range (e.g. main...HEAD or HEAD~1...HEAD). Omit for unstaged working tree diff." },
        testCmd: { type: "string", description: "Optional test command override (auto-detected if omitted)." },
        maxMutants: { type: "number", description: "Max mutants to test (default: 25)." },
      },
    },
  },
];

async function defaultVerifyDiffTests(
  defaultCwd: string,
  args: { range?: string; testCmd?: string; maxMutants?: number; cwd?: string }
): Promise<MutationReport> {
  const repoDir = args.cwd ? resolve(args.cwd) : defaultCwd;
  const hunks = getGitDiffHunks(repoDir, args.range);
  const allMutants: Mutant[] = [];
  let nextId = 1;
  for (const h of hunks) {
    const abs = resolve(repoDir, h.filePath);
    const src = readFileSync(abs, "utf8");
    const generated = generateMutantsForFile(h.filePath, src, h.changedLines, nextId);
    nextId += generated.length;
    allMutants.push(...generated);
  }
  const testCmd = args.testCmd?.trim() || detectTestCommand(repoDir);
  return runMutationSuite({
    repoDir,
    mutants: allMutants,
    testCmd,
    range: args.range ?? "working-tree",
    maxMutants: args.maxMutants ?? 25,
  });
}

export function startMcpStdioServer(opts: McpServerOptions): () => void {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const verifyRunner = opts.verifyFn ?? ((a) => defaultVerifyDiffTests(opts.workspaceDir, a));
  let closed = false;
  let queue: Promise<void> = Promise.resolve();

  const send = (payload: Record<string, unknown>): void => {
    if (closed || output.writableEnded || output.destroyed) return;
    output.write(`${JSON.stringify(payload)}\n`);
  };

  const handleRequest = async (req: JsonRpcRequest): Promise<void> => {
    if (req.id === undefined || req.id === null) return;

    if (req.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "killdiff", version: "0.1.0" },
        },
      });
      return;
    }

    if (req.method === "ping") {
      send({ jsonrpc: "2.0", id: req.id, result: {} });
      return;
    }

    if (req.method === "tools/list") {
      send({ jsonrpc: "2.0", id: req.id, result: { tools: TOOL_DEFINITIONS } });
      return;
    }

    if (req.method === "tools/call") {
      const params = req.params ?? {};
      const toolName = typeof params.name === "string" ? params.name : "";
      const args = (params.arguments && typeof params.arguments === "object"
        ? params.arguments
        : {}) as Record<string, unknown>;

      try {
        if (toolName !== "verify_diff_tests") {
          throw new Error(`Unknown MCP tool: ${toolName}`);
        }
        const report = await verifyRunner({
          range: typeof args.range === "string" ? args.range : undefined,
          testCmd: typeof args.testCmd === "string" ? args.testCmd : undefined,
          maxMutants:
            typeof args.maxMutants === "number" && Number.isFinite(args.maxMutants) && args.maxMutants > 0
              ? Math.min(100, Math.floor(args.maxMutants))
              : 25,
        });
        const compact = {
          range: report.range,
          mutationScore: report.mutationScore,
          killed: report.killed,
          survived: report.survived,
          timedOut: report.timedOut,
          totalMutants: report.totalMutants,
          survivors: report.results
            .filter((r) => r.status === "SURVIVED")
            .map((r) => ({
              file: r.mutant.filePath,
              line: r.mutant.line,
              operator: r.mutant.operator,
              mutation: `${r.mutant.original} -> ${r.mutant.replacement}`,
              code: r.mutant.lineText,
            })),
        };
        send({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: JSON.stringify(compact, null, 2) }] },
        });
        return;
      } catch (err) {
        send({
          jsonrpc: "2.0",
          id: req.id,
          result: { isError: true, content: [{ type: "text", text: (err as Error).message }] },
        });
        return;
      }
    }

    send({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    });
  };

  const rl = createInterface({ input, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      return;
    }
    const rec = parsed as Record<string, unknown>;
    if (rec.jsonrpc !== "2.0" || typeof rec.method !== "string" || rec.method.length === 0) {
      const reqId = typeof rec.id === "string" || typeof rec.id === "number" ? rec.id : null;
      send({ jsonrpc: "2.0", id: reqId, error: { code: -32600, message: "Invalid Request" } });
      return;
    }

    queue = queue
      .then(() => handleRequest(rec as unknown as JsonRpcRequest))
      .catch((err) => {
        const reqId = typeof rec.id === "string" || typeof rec.id === "number" ? rec.id : null;
        if (reqId !== null) {
          send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: (err as Error).message } });
        }
      });
  });

  rl.on("close", () => {
    closed = true;
  });

  return () => {
    closed = true;
    rl.close();
  };
}
