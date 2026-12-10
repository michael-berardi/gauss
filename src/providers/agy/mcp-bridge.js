import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

/**
 * Per-session loopback HTTP MCP server for the Antigravity ACP bridge.
 * - Binds strictly to 127.0.0.1 on an ephemeral port.
 * - Authenticates every POST with a 32-byte random Bearer token compared via timingSafeEqual(sha256).
 * - Flushes headers immediately on `tools/call` and sends periodic whitespace keepalives so
 *   long-running Gauss `bash` commands never hit HTTP MCP client timeouts.
 */

const MAX_BODY = 1_048_576;
export const MCP_SERVER_NAME = "gauss-tools";

function digest(value) {
  return createHash("sha256").update(String(value)).digest();
}

function sendJson(res, id, result) {
  const body = JSON.stringify({ jsonrpc: "2.0", id, result });
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function sendError(res, id, code, message) {
  const body = JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

export function createMcpBridge({ tools = [], onCall } = {}) {
  const advertised = (tools || [])
    .filter((t) => typeof t?.name === "string" && t.name)
    .map((t) => ({
      name: t.name,
      description: t.description || "",
      inputSchema: t.parameters || t.inputSchema || { type: "object", properties: {} },
    }));

  let server = null;
  let token = "";
  let closed = false;

  function authorized(req) {
    const auth = req.headers.authorization || "";
    if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return false;
    return timingSafeEqual(digest(auth.slice(7)), digest(token));
  }

  async function handle(req, res) {
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }
    if (!authorized(req)) {
      res.writeHead(401, { "www-authenticate": "Bearer" }).end();
      return;
    }
    req.setEncoding("utf8"); // a character may be split across chunks
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > MAX_BODY) {
        res.writeHead(413).end();
        return;
      }
    }
    let msg;
    try { msg = JSON.parse(raw); } catch { res.writeHead(400).end(); return; }
    if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      res.writeHead(400).end();
      return;
    }

    const id = msg.id ?? null;
    switch (msg.method) {
      case "initialize":
        sendJson(res, id, {
          protocolVersion: msg.params?.protocolVersion || "2024-11-05",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: MCP_SERVER_NAME, version: "1.0.0" },
        });
        return;
      case "notifications/initialized":
      case "notifications/cancelled":
      case "ping":
        sendJson(res, id, {});
        return;
      case "tools/list":
        sendJson(res, id, { tools: advertised });
        return;
      case "tools/call": {
        const name = msg.params?.name;
        if (!advertised.some((t) => t.name === name)) {
          sendError(res, id, -32602, `Unknown Gauss tool "${String(name)}"`);
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json",
          "cache-control": "no-cache",
          "x-accel-buffering": "no",
        });
        const keepAlive = setInterval(() => {
          if (!res.writableEnded) res.write("\n");
        }, 15_000);
        keepAlive.unref?.();
        try {
          const outcome = await onCall({ name, arguments: msg.params?.arguments || {} });
          clearInterval(keepAlive);
          const result = {
            content: [{ type: "text", text: String(outcome?.text ?? "") }],
            ...(outcome?.isError ? { isError: true } : {}),
          };
          res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
        } catch (err) {
          clearInterval(keepAlive);
          if (!res.writableEnded) {
            res.end(JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: { isError: true, content: [{ type: "text", text: err.message || String(err) }] },
            }));
          }
        }
        return;
      }
      default:
        sendError(res, id, -32601, `Unsupported MCP method "${msg.method}"`);
    }
  }

  return {
    async start() {
      token = randomBytes(32).toString("hex");
      server = createServer((req, res) => {
        handle(req, res).catch(() => {
          if (!res.headersSent) res.writeHead(500).end();
          else res.destroy();
        });
      });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen({ host: "127.0.0.1", port: 0 }, () => {
          server.off("error", reject);
          resolve();
        });
      });
      const { port } = server.address();
      return {
        type: "http",
        name: MCP_SERVER_NAME,
        url: `http://127.0.0.1:${port}/mcp`,
        headers: [{ name: "Authorization", value: `Bearer ${token}` }],
      };
    },

    async close() {
      if (closed) return;
      closed = true;
      if (!server) return;
      await new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
      server = null;
    },
  };
}
