import type { Readable, Writable } from "node:stream";
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getGitDiffHunks, resolveContainedPath } from "../git/diff.js";
import { generateMutantsForFile } from "../mutate/operators.js";
import { detectTestCommand } from "../runner/detect.js";
import { MAX_TIMEOUT_MS, MIN_TIMEOUT_MS, runMutationSuite } from "../runner/sandbox.js";
import type { Mutant, MutationReport } from "../types.js";
import { KILLDIFF_VERSION } from "../version.js";

export interface McpServerOptions {
  input?: Readable;
  output?: Writable;
  workspaceDir: string;
  verifyFn?: (args: { range?: string; testCmd?: string; maxMutants?: number; timeoutMs?: number; cwd?: string }) => Promise<MutationReport>;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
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
        timeoutMs: {
          type: "number",
          description: "Time limit in ms for the baseline run and each mutant run (1000..86400000). Default: 60000 baseline, 2.5x baseline per mutant.",
        },
      },
    },
  },
];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function isValidJsonRpcId(v: unknown): v is string | number | null {
  if (v === null) return true;
  if (typeof v === "string") return true;
  if (typeof v === "number" && Number.isFinite(v)) return true;
  return false;
}

async function defaultVerifyDiffTests(
  defaultCwd: string,
  args: { range?: string; testCmd?: string; maxMutants?: number; timeoutMs?: number; cwd?: string }
): Promise<MutationReport> {
  const repoDir = args.cwd ? resolve(args.cwd) : defaultCwd;
  const hunks = getGitDiffHunks(repoDir, args.range);
  const allMutants: Mutant[] = [];
  let nextId = 1;
  for (const h of hunks) {
    const abs = resolveContainedPath(repoDir, h.filePath);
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
    timeoutMs: args.timeoutMs,
  });
}

export function startMcpStdioServer(opts: McpServerOptions): () => void {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const verifyRunner = opts.verifyFn ?? ((a) => defaultVerifyDiffTests(opts.workspaceDir, a));
  let stopped = false;
  let queue: Promise<void> = Promise.resolve();

  input.on("error", () => {
    // Ignore client pipe disconnect errors
  });
  output.on("error", () => {
    // Ignore EPIPE on client disconnect
  });

  const send = (payload: Record<string, unknown>): void => {
    if (stopped || output.writableEnded || output.destroyed) return;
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
          serverInfo: { name: "killdiff", version: KILLDIFF_VERSION },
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
      if (!isPlainObject(req.params)) {
        send({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32602, message: "Invalid params: expected object" },
        });
        return;
      }
      const params = req.params;
      if (typeof params.name !== "string" || params.name.trim().length === 0) {
        send({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32602, message: "Invalid params: missing tool name" },
        });
        return;
      }
      if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
        send({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32602, message: "Invalid params: arguments must be an object" },
        });
        return;
      }

      const toolName = params.name;
      const args = (params.arguments ?? {}) as Record<string, unknown>;

      if (args.range !== undefined && typeof args.range !== "string") {
        send({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32602, message: "Invalid params: range must be a string" },
        });
        return;
      }
      if (args.testCmd !== undefined && (typeof args.testCmd !== "string" || args.testCmd.trim().length === 0)) {
        send({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32602, message: "Invalid params: testCmd must be a non-empty string" },
        });
        return;
      }
      let maxMutants = 25;
      if (args.maxMutants !== undefined) {
        if (
          typeof args.maxMutants !== "number" ||
          !Number.isInteger(args.maxMutants) ||
          args.maxMutants < 1 ||
          args.maxMutants > 100
        ) {
          send({
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32602, message: "Invalid params: maxMutants must be an integer 1..100" },
          });
          return;
        }
        maxMutants = args.maxMutants;
      }

      let timeoutMs: number | undefined;
      if (args.timeoutMs !== undefined) {
        if (
          typeof args.timeoutMs !== "number" ||
          !Number.isInteger(args.timeoutMs) ||
          args.timeoutMs < MIN_TIMEOUT_MS ||
          args.timeoutMs > MAX_TIMEOUT_MS
        ) {
          send({
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32602, message: `Invalid params: timeoutMs must be an integer ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS}` },
          });
          return;
        }
        timeoutMs = args.timeoutMs;
      }

      try {
        if (toolName !== "verify_diff_tests") {
          throw new Error(`Unknown MCP tool: ${toolName}`);
        }
        const report = await verifyRunner({
          range: args.range as string | undefined,
          testCmd: args.testCmd as string | undefined,
          maxMutants,
          timeoutMs,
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
    if (!isPlainObject(parsed)) {
      send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      return;
    }
    const rec = parsed;
    const hasId = Object.prototype.hasOwnProperty.call(rec, "id");
    if (hasId && !isValidJsonRpcId(rec.id)) {
      send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      return;
    }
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

  // Do NOT drop queued async responses on stdin EOF; allow in-flight queue to finish writing to stdout.
  return () => {
    stopped = true;
    rl.close();
  };
}
