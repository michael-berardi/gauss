import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

/**
 * Per-session loopback HTTP MCP server for the Antigravity ACP bridge.
 * - Binds strictly to 127.0.0.1 on an ephemeral port.
 * - Authenticates every POST with a 32-byte random Bearer token compared via timingSafeEqual(sha256).
 * - Flushes headers immediately on `tools/call` and sends periodic whitespace keepalives for
 *   idle-read timeouts, while also reporting dropped/errored HTTP streams so the ACP session can
 *   recover if the client enforces a total per-request deadline.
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

export function createMcpBridge({ tools = [], onCall, onTransportFailure } = {}) {
  const toAdvertised = (list) => (list || [])
    .filter((t) => typeof t?.name === "string" && t.name)
    .map((t) => ({
      name: t.name,
      description: t.description || "",
      inputSchema: t.parameters || t.inputSchema || { type: "object", properties: {} },
    }));
  let advertised = toAdvertised(tools);
  const everAdvertised = new Set(advertised.map((t) => t.name));
  let hasListed = false;
  let lastListedKey = "";
  let lastNotifiedKey = "";
  const listKey = (rows) => {
    const canonical = [...rows]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
    return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
  };
  const hasPendingToolListChange = () => Boolean(hasListed && listKey(advertised) !== lastListedKey);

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

    const isNotification = msg.id === undefined;
    const id = msg.id ?? null;
    switch (msg.method) {
      case "initialize":
        sendJson(res, id, {
          protocolVersion: msg.params?.protocolVersion || "2024-11-05",
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: MCP_SERVER_NAME, version: "1.0.0" },
        });
        return;
      case "notifications/initialized":
      case "notifications/cancelled":
      case "notifications/roots/list_changed":
        if (isNotification) {
          res.writeHead(202).end();
          return;
        }
        sendJson(res, id, {});
        return;
      case "ping":
        sendJson(res, id, {});
        return;
      case "tools/list":
        hasListed = true;
        lastListedKey = listKey(advertised);
        lastNotifiedKey = lastListedKey;
        sendJson(res, id, { tools: advertised });
        return;
      case "prompts/list":
        sendJson(res, id, { prompts: [] });
        return;
      case "resources/list":
        sendJson(res, id, { resources: [] });
        return;
      case "resources/templates/list":
        sendJson(res, id, { resourceTemplates: [] });
        return;
      case "resources/read":
        sendJson(res, id, { contents: [] });
        return;
      case "tools/call": {
        const name = msg.params?.name;
        const isKnown = advertised.some((t) => t.name === name);
        const isRetiredLoader = !isKnown && name === "load_tools" && everAdvertised.has("load_tools");
        if (!isKnown && !isRetiredLoader) {
          // Models guess names such as read_file or list_tools; the answer says what there is.
          const known = advertised.map((t) => t.name).join(", ");
          const guess = String(name).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 80);
          sendJson(res, id, {
            content: [{ type: "text", text: `There is no tool named ${guess}. The ${MCP_SERVER_NAME} tools are: ${known}.` }],
            isError: true,
          });
          return;
        }
        if (isRetiredLoader) {
          const loadedNames = advertised.map((t) => t.name).filter((n) => n !== "bash");
          const msgText = loadedNames.length
            ? `Tools already loaded: ${loadedNames.join(", ")}.`
            : "Tools are already loaded.";
          const wantsSse = String(req.headers.accept || "").toLowerCase().includes("text/event-stream");
          const msgJson = JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: msgText }] } });
          if (wantsSse) {
            let prefix = "";
            const nextKey = listKey(advertised);
            const prevNotified = lastNotifiedKey;
            let sentNotice = false;
            if (hasPendingToolListChange() && nextKey !== lastNotifiedKey) {
              lastNotifiedKey = nextKey;
              sentNotice = true;
              prefix = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`;
            }
            const body = `${prefix}event: message\ndata: ${msgJson}\n\n`;
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" });
            await new Promise((resolve) => {
              let doneOnce = false;
              const finish = (failed) => {
                if (doneOnce) return;
                doneOnce = true;
                res.off("error", onErr);
                res.off("close", onClose);
                if (failed && sentNotice && lastNotifiedKey === nextKey) lastNotifiedKey = prevNotified;
                resolve();
              };
              const onErr = () => finish(true);
              const onClose = () => finish(!res.writableFinished);
              res.once("error", onErr);
              res.once("close", onClose);
              try {
                res.end(body, (err) => finish(Boolean(err)));
              } catch {
                finish(true);
              }
            });
          } else {
            res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(msgJson) });
            res.end(msgJson);
          }
          return;
        }
        const wantsSse = String(req.headers.accept || "").toLowerCase().includes("text/event-stream");
        res.writeHead(200, {
          "content-type": wantsSse ? "text/event-stream" : "application/json",
          "cache-control": "no-cache, no-transform",
          "x-accel-buffering": "no",
        });
        if (wantsSse) res.flushHeaders?.();

        let finished = false;
        let failed = false;
        let keepAlive = null;
        const isAlive = () => !closed && !finished && !failed && !res.destroyed && !res.writableEnded && !res.socket?.destroyed;

        const failTransport = (reason) => {
          if (closed || finished || failed) return;
          failed = true;
          if (keepAlive) {
            clearInterval(keepAlive);
            keepAlive = null;
          }
          try { onTransportFailure?.({ name, id, reason }); } catch { /* ignore */ }
        };

        const onReqAborted = () => failTransport("MCP client aborted tools/call request");
        const onResError = (err) => failTransport(`MCP response error: ${err?.message || err}`);
        const onResClose = () => {
          if (!res.writableFinished) {
            failTransport("MCP client closed tools/call connection before response completed");
          }
        };
        req.once("aborted", onReqAborted);
        res.once("error", onResError);
        res.once("close", onResClose);

        keepAlive = setInterval(() => {
          if (closed || finished || failed) return;
          if (!isAlive()) {
            failTransport("MCP response stream closed during tools/call");
            return;
          }
          try {
            res.write(wantsSse ? ": keepalive\n\n" : "\n", (err) => {
              if (err) failTransport(`MCP keepalive write failed: ${err.message}`);
            });
          } catch (err) {
            failTransport(`MCP keepalive write threw: ${err.message}`);
          }
        }, 15_000);
        keepAlive.unref?.();

        const cleanup = () => {
          if (keepAlive) {
            clearInterval(keepAlive);
            keepAlive = null;
          }
          req.off("aborted", onReqAborted);
          res.off("error", onResError);
          res.off("close", onResClose);
        };

        const finishWithPayload = async (payload) => {
          if (closed) {
            cleanup();
            return false;
          }
          if (!isAlive()) {
            failTransport("MCP response stream closed before tools/call result could be delivered");
            cleanup();
            return false;
          }
          return await new Promise((resolve) => {
            let settled = false;
            const done = (err) => {
              if (settled) return;
              settled = true;
              res.off("error", onEndError);
              res.off("close", onEndClose);
              if (err) failTransport(`MCP response write failed: ${err.message || err}`);
              else finished = true;
              cleanup();
              resolve(!err);
            };
            const onEndError = (err) => done(err);
            const onEndClose = () => done(res.writableFinished ? null : new Error("connection closed"));
            res.once("error", onEndError);
            res.once("close", onEndClose);
            try {
              res.end(payload, (err) => done(err || null));
            } catch (err) {
              done(err);
            }
          });
        };

        try {
          const outcome = await onCall({ name, arguments: msg.params?.arguments || {}, isAlive });
          const content = [{ type: "text", text: String(outcome?.text ?? "") }];
          if (Array.isArray(outcome?.images)) {
            for (const img of outcome.images) {
              if (img && typeof img.data === "string" && img.data) {
                content.push({
                  type: "image",
                  data: img.data,
                  mimeType: img.mimeType || img.mime || "image/png",
                });
              }
            }
          }
          const result = {
            content,
            ...(outcome?.isError ? { isError: true } : {}),
          };
          const msgJson = JSON.stringify({ jsonrpc: "2.0", id, result });
          if (wantsSse) {
            let prefix = "";
            const nextKey = listKey(advertised);
            const prevNotified = lastNotifiedKey;
            let sentNotice = false;
            if (hasPendingToolListChange() && nextKey !== lastNotifiedKey) {
              lastNotifiedKey = nextKey;
              sentNotice = true;
              prefix = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`;
            }
            const ok = await finishWithPayload(`${prefix}event: message\ndata: ${msgJson}\n\n`);
            if (!ok && sentNotice && lastNotifiedKey === nextKey) {
              lastNotifiedKey = prevNotified;
            }
          } else {
            await finishWithPayload(msgJson);
          }
        } catch (err) {
          const errJson = JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: err.message || String(err) }] },
          });
          await finishWithPayload(wantsSse ? `event: message\ndata: ${errJson}\n\n` : errJson);
        }
        return;
      }
      default:
        if (msg.method.startsWith("notifications/")) {
          if (isNotification) {
            res.writeHead(202).end();
            return;
          }
          sendJson(res, id, {});
          return;
        }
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

    setTools(nextTools) {
      const prevKey = listKey(advertised);
      advertised = toAdvertised(nextTools);
      for (const t of advertised) everAdvertised.add(t.name);
      if (listKey(advertised) !== prevKey) {
        // Reset notification ack so A -> B -> A -> B transitions re-notify until tools/list refreshes.
        lastNotifiedKey = "";
      }
    },

    hasPendingToolListChange,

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
