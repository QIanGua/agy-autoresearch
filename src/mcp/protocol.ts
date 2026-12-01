import * as readline from "node:readline";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<{ text: string; isError?: boolean }>;
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
  reader: () => Promise<string>;
}

export interface McpServerInfo {
  name: string;
  version: string;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const PROTOCOL_VERSION = "2025-03-26";

export class StdioMcpServer {
  private readonly info: McpServerInfo;
  private readonly tools = new Map<string, McpToolDefinition>();
  private readonly resources = new Map<string, McpResourceDefinition>();

  constructor(info: McpServerInfo) {
    this.info = info;
  }

  registerTool(tool: McpToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  registerResource(resource: McpResourceDefinition): void {
    this.resources.set(resource.uri, resource);
  }

  async handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const id = req.id;

    // Notifications (no id) require no response
    if (id === undefined) {
      return null;
    }

    try {
      switch (req.method) {
        case "initialize": {
          const clientVersion =
            typeof req.params?.protocolVersion === "string"
              ? req.params.protocolVersion
              : PROTOCOL_VERSION;
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: clientVersion,
              capabilities: {
                tools: {},
                resources: {},
              },
              serverInfo: this.info,
            },
          };
        }

        case "ping":
          return { jsonrpc: "2.0", id, result: {} };

        case "tools/list":
          return {
            jsonrpc: "2.0",
            id,
            result: {
              tools: [...this.tools.values()].map((t) => ({
                name: t.name,
                description: t.description,
                inputSchema: t.inputSchema,
              })),
            },
          };

        case "tools/call": {
          const name = typeof req.params?.name === "string" ? req.params.name : "";
          const tool = this.tools.get(name);
          if (!tool) {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: `Unknown tool: ${name}` },
            };
          }
          const rawArgs = req.params?.arguments;
          const args =
            rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
              ? (rawArgs as Record<string, unknown>)
              : {};
          const out = await tool.handler(args);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: out.text }],
              ...(out.isError ? { isError: true } : {}),
            },
          };
        }

        case "resources/list":
          return {
            jsonrpc: "2.0",
            id,
            result: {
              resources: [...this.resources.values()].map((r) => ({
                uri: r.uri,
                name: r.name,
                description: r.description,
                mimeType: r.mimeType,
              })),
            },
          };

        case "resources/read": {
          const uri = typeof req.params?.uri === "string" ? req.params.uri : "";
          const resource = this.resources.get(uri);
          if (!resource) {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: `Unknown resource: ${uri}` },
            };
          }
          const text = await resource.reader();
          return {
            jsonrpc: "2.0",
            id,
            result: {
              contents: [{ uri: resource.uri, mimeType: resource.mimeType, text }],
            },
          };
        }

        default:
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Method not found: ${req.method}` },
          };
      }
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  startStdio(onClose?: () => void | Promise<void>): void {
    const rl = readline.createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
    });

    // Serialize incoming requests so concurrent run_experiment calls never race on .auto/ or VCS locks
    let queue: Promise<void> = Promise.resolve();

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: JsonRpcRequest;
      try {
        parsed = JSON.parse(trimmed) as JsonRpcRequest;
      } catch {
        const errResp: JsonRpcResponse = {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        };
        process.stdout.write(JSON.stringify(errResp) + "\n");
        return;
      }

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.method !== "string") {
        const errResp: JsonRpcResponse = {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request" },
        };
        process.stdout.write(JSON.stringify(errResp) + "\n");
        return;
      }

      queue = queue
        .then(() => this.handleRequest(parsed))
        .then((resp) => {
          if (resp) {
            process.stdout.write(JSON.stringify(resp) + "\n");
          }
        });
    });

    rl.on("close", () => {
      void queue.finally(async () => {
        if (onClose) await onClose();
      });
    });
  }
}
