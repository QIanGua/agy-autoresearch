import { createServer, type Server, type ServerResponse } from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { extractSessionName } from "./jsonl.ts";
import { sessionFilePath } from "./paths.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "../..");

export interface DashboardServerHandle {
  url: string;
  port: number;
  workDir: string;
  broadcastUpdate: () => void;
  close: () => Promise<void>;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderDashboardHtml(workDir: string): string {
  const templatePath = path.join(PLUGIN_ROOT, "assets", "template.html");
  const template = fs.readFileSync(templatePath, "utf8");
  const jsonlPath = sessionFilePath(workDir, "log");
  const raw = fs.existsSync(jsonlPath) ? fs.readFileSync(jsonlPath, "utf8") : "";
  const title = extractSessionName(raw);
  return template.replace(/__AUTORESEARCH_TITLE__/g, escapeHtml(title));
}

export async function startDashboardServer(
  workDir: string,
  port = 0,
): Promise<DashboardServerHandle> {
  const resolvedWorkDir = path.resolve(workDir);
  const clients = new Set<ServerResponse>();

  const broadcastUpdate = () => {
    for (const res of clients) {
      try {
        res.write("event: jsonl-updated\n");
        res.write(`data: ${Date.now()}\n\n`);
      } catch {
        clients.delete(res);
      }
    }
  };

  // Watch .auto/log.jsonl for changes from any process
  const jsonlPath = sessionFilePath(resolvedWorkDir, "log");
  let watcher: fs.FSWatcher | null = null;
  try {
    const watchDir = path.dirname(jsonlPath);
    if (fs.existsSync(watchDir)) {
      watcher = fs.watch(watchDir, (_event, filename) => {
        if (!filename || filename === path.basename(jsonlPath)) {
          broadcastUpdate();
        }
      });
    }
  } catch {
    // Watching is best-effort
  }

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(": connected\n\n");
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }

    if (url.pathname === "/" || url.pathname === "/index.html") {
      try {
        const html = renderDashboardHtml(resolvedWorkDir);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
      } catch (err) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`Failed to render dashboard: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }

    if (url.pathname === "/autoresearch.jsonl" || url.pathname === "/.auto/log.jsonl") {
      const target = sessionFilePath(resolvedWorkDir, "log");
      if (!fs.existsSync(target)) {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      fs.createReadStream(target).pipe(res);
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  const boundPort = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind dashboard server"));
        return;
      }
      resolve(addr.port);
    });
  });

  return {
    url: `http://127.0.0.1:${boundPort}`,
    port: boundPort,
    workDir: resolvedWorkDir,
    broadcastUpdate,
    close: async () => {
      watcher?.close();
      for (const client of clients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      clients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
