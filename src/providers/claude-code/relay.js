import * as http from "node:http";
import * as https from "node:https";
import { randomBytes } from "node:crypto";
import { applyDefaultCacheBreakpoints, capCacheBreakpoints } from "../cache-control.js";
import { toJsonBody } from "../content.js";
import { redactSecrets } from "../../errors.js";
import { incompleteStreamError, parseAnthropicSseChunk, streamEventError } from "../anthropic.js";

/**
 * Loopback Anthropic Messages turn-relay for the Claude Code subscription shim.
 *
 * - Listens only on 127.0.0.1 with an ephemeral port and a random per-session path prefix.
 * - Rejects browser Origin headers and denies any second upstream attempt in the same turn
 *   so Claude Code never runs an unwanted recovery turn after an inert MCP tool_use.
 * - Rewrites outbound `messages` to Gauss's canonical conversation while preserving Claude Code's
 *   initial static prefix and enforcing Anthropic's 4-breakpoint cache_control cap.
 * - Captures exact SSE events (text, thinking+signature, tool_use, usage, stop_reason) directly.
 */

const STRIPPED_REQ_HEADERS = new Set([
  "host", "connection", "content-length", "transfer-encoding",
  "proxy-authorization", "proxy-connection", "accept-encoding",
]);
const STRIPPED_RES_HEADERS = new Set(["connection", "transfer-encoding", "server", "date"]);
const RETRYABLE_STATUS = new Set([500, 502, 503, 504, 529]);

export class ClaudeTurnRelay {
  constructor({ upstreamBase = "https://api.anthropic.com", idleTimeoutMs = 180_000, startupTimeoutMs = 60_000, allowApiKey = false } = {}) {
    this.upstreamBase = new URL(upstreamBase);
    this.allowApiKey = allowApiKey;
    this.idleTimeoutMs = idleTimeoutMs;
    this.startupTimeoutMs = Number.isFinite(startupTimeoutMs) && startupTimeoutMs > 0 ? startupTimeoutMs : 60_000;
    this.prefix = `/${randomBytes(12).toString("hex")}`;
    this.baseUrl = "";
    this.closed = false;
    this.turn = null;
    this.sockets = new Set();
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: err.message } }));
        } else {
          res.destroy();
        }
      });
    });
  }

  async start() {
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen({ host: "127.0.0.1", port: 0 }, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    const addr = this.server.address();
    this.baseUrl = `http://127.0.0.1:${addr.port}${this.prefix}`;
    return this.baseUrl;
  }

  beginTurn({ transformPayload, unmapToolName = (n) => n, onDelta, signal } = {}) {
    if (this.closed) throw new Error("Claude Code turn relay is closed");
    if (signal?.aborted) throw new Error("Turn cancelled"); // its abort event has already passed
    // One turn at a time: a second caller would receive the first one's reply.
    if (this.turn && !this.turn.settled && !this.turn.controller.signal.aborted) {
      throw new Error("Claude Code turn relay is busy with another turn");
    }
    const controller = new AbortController();
    const onAbort = () => this.finishTurn(signal?.reason || new Error("Turn cancelled"));
    signal?.addEventListener("abort", onAbort, { once: true });

    let resolveDone;
    let rejectDone;
    const done = new Promise((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    // A caller may abandon the turn before awaiting it (for example, if writing to the CLI fails).
    done.catch(() => {});
    // The upstream idle watchdog only starts after a request arrives. Bound the CLI startup gap too.
    const startup = setTimeout(() => {
      this.finishTurn(new Error(`Claude Code CLI startup timeout (${this.startupTimeoutMs}ms): no complete request reached the relay`));
    }, this.startupTimeoutMs);
    startup.unref?.();
    this.turn = {
      startup,
      used: false,
      transformPayload,
      unmapToolName,
      onDelta,
      controller,
      cleanupSignal: () => {
        clearTimeout(startup);
        signal?.removeEventListener("abort", onAbort);
      },
      state: {
        blocks: [],
        toolJson: new Map(),
        stopReason: "end_turn",
        usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 },
        error: null,
      },
      done,
      resolveDone,
      rejectDone,
      settled: false,
    };
    return this.turn;
  }

  finishTurn(reason = new Error("Claude Code turn cancelled")) {
    if (!this.turn) return;
    const t = this.turn;
    this._failTurn(t, reason);
    t.controller.abort(reason);
    for (const s of this.sockets) {
      try { s.destroy(); } catch { /* ignore */ }
    }
    this.sockets.clear();
  }

  async close() {
    this.closed = true;
    this.finishTurn(new Error("Claude Code turn relay closed"));
    await new Promise((resolve) => {
      if (!this.server.listening) return resolve();
      this.server.closeAllConnections?.();
      this.server.close(() => resolve());
    });
  }

  async readBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks);
  }

  async handle(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method !== "POST" || url.pathname !== `${this.prefix}/v1/messages` || req.headers.origin) {
      res.writeHead(404).end();
      return;
    }

    const t = this.turn;
    if (!t || t.used || t.controller.signal.aborted) {
      const denied = Buffer.from(JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message: "GAUSS_CLAUDE_TURN_RELAY_CONSUMED" },
      }));
      res.writeHead(400, { "content-type": "application/json", "content-length": denied.length }).end(denied);
      return;
    }
    t.used = true;
    this.sockets.add(req);
    this.sockets.add(res);
    res.once("close", () => { this.sockets.delete(req); this.sockets.delete(res); });

    // A CLI signed in with a Console API key sends x-api-key: that bills the API account, not the subscription.
    if (req.headers["x-api-key"] && !this.allowApiKey) {
      const message = "Claude Code is signed in with an API key, not a Claude subscription; run `claude auth login`";
      this._failTurn(t, new Error(message));
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({
        type: "error",
        error: { type: "authentication_error", message },
      }));
      return;
    }

    let bodyBuf;
    try {
      const rawBody = await this.readBody(req);
      clearTimeout(t.startup);
      if (t.controller.signal.aborted) return;
      const payload = JSON.parse(rawBody.toString("utf8"));
      if (t.transformPayload) {
        t.transformPayload(payload);
      } else {
        capCacheBreakpoints(payload);
      }
      bodyBuf = Buffer.from(toJsonBody(payload), "utf8");
    } catch (err) {
      this._failTurn(t, new Error(`Claude Code relay transform failed: ${err.message}`));
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message: err.message },
      }));
      return;
    }

    const forwardHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!v || STRIPPED_REQ_HEADERS.has(k.toLowerCase())) continue;
      forwardHeaders[k] = v;
    }
    forwardHeaders["content-length"] = String(bodyBuf.length);
    forwardHeaders["accept-encoding"] = "identity";

    const maxAttempts = 3;
    let lastErr = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (t.controller.signal.aborted) {
        this._failTurn(t, new Error("Turn aborted"));
        res.destroy();
        return;
      }
      try {
        // The last attempt passes the upstream's own error through: swallowing it would leave the CLI and the turn waiting.
        const result = await this._forwardOnce(url.search, forwardHeaders, bodyBuf, res, t, attempt < maxAttempts);
        if (result.retry) {
          await new Promise((r) => setTimeout(r, 400 * attempt));
          continue;
        }
        return;
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts && !res.headersSent && !t.controller.signal.aborted) {
          await new Promise((r) => setTimeout(r, 400 * attempt));
          continue;
        }
        this._failTurn(t, err);
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({
            type: "error",
            error: { type: "api_error", message: err.message },
          }));
        } else {
          res.destroy();
        }
        return;
      }
    }

    if (lastErr) this._failTurn(t, lastErr);
  }

  _forwardOnce(search, headers, bodyBuf, clientRes, turn, mayRetry = false) {
    return new Promise((resolve, reject) => {
      let idleTimer = null;
      // Armed before the first byte too: an upstream that accepts the request and then says nothing is also idle.
      const armIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          upReq.destroy(new Error(`Claude Code upstream idle timeout (${this.idleTimeoutMs}ms) (upstream_error)`));
        }, this.idleTimeoutMs);
        idleTimer.unref?.();
      };
      const isHttps = this.upstreamBase.protocol === "https:";
      const transport = isHttps ? https : http;
      const upstreamPath = `${this.upstreamBase.pathname.replace(/\/+$/, "")}/v1/messages${search || ""}`;

      const upReq = transport.request({
        protocol: this.upstreamBase.protocol,
        hostname: this.upstreamBase.hostname,
        port: this.upstreamBase.port || (isHttps ? 443 : 80),
        path: upstreamPath,
        method: "POST",
        headers,
      }, (upRes) => {
        const status = upRes.statusCode || 500;
        if (mayRetry && RETRYABLE_STATUS.has(status) && !clientRes.headersSent) {
          clearTimeout(idleTimer);
          upRes.resume();
          resolve({ retry: true });
          return;
        }

        const outHeaders = {};
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (v !== undefined && !STRIPPED_RES_HEADERS.has(k.toLowerCase())) outHeaders[k] = v;
        }
        clientRes.writeHead(status, outHeaders);

        const isSse = String(upRes.headers["content-type"] || "").includes("text/event-stream");
        const decoder = new TextDecoder();
        const errChunks = [];
        armIdle();

        upRes.on("data", (chunk) => {
          armIdle();
          if (status >= 200 && status < 300 && isSse) {
            try {
              parseAnthropicSseChunk(turn.state, decoder.decode(chunk, { stream: true }), turn.onDelta, turn.unmapToolName);
            } catch (err) { // a listener that throws fails its turn, not the host process
              upReq.destroy(err);
              return;
            }
          } else {
            errChunks.push(chunk);
          }
          if (!clientRes.destroyed) clientRes.write(chunk);
        });

        upRes.on("end", () => {
          clearTimeout(idleTimer);
          if (status >= 200 && status < 300 && isSse) {
            try {
              parseAnthropicSseChunk(turn.state, `${decoder.decode()}\n\n`, turn.onDelta, turn.unmapToolName);
            } catch (err) { // a listener that throws fails its turn, not the host process
              turn.state.error ??= err.message;
            }
            if (!clientRes.destroyed) clientRes.end();
            if (turn.state.error) {
              this._failTurn(turn, streamEventError("Claude Code stream error", turn.state));
            } else if (!turn.state.complete) {
              this._failTurn(turn, incompleteStreamError("Claude Code"));
            } else {
              this._succeedTurn(turn);
            }
          } else if (status >= 200 && status < 300) {
            // Non-SSE JSON response fallback
            const raw = Buffer.concat(errChunks).toString("utf8");
            if (!clientRes.destroyed) clientRes.end();
            try {
              const msg = JSON.parse(raw);
              turn.state.blocks = (msg.content || []).map((b) => (
                b.type === "tool_use" ? { ...b, name: turn.unmapToolName(b.name) } : b
              ));
              turn.state.stopReason = msg.stop_reason || "end_turn";
              if (msg.usage) {
                turn.state.usage = {
                  input: msg.usage.input_tokens || 0,
                  cacheRead: msg.usage.cache_read_input_tokens || 0,
                  cacheWrite: msg.usage.cache_creation_input_tokens || 0,
                  output: msg.usage.output_tokens || 0,
                  reasoning: 0,
                };
              }
              this._succeedTurn(turn);
            } catch (e) {
              this._failTurn(turn, new Error(`Claude Code invalid JSON response: ${e.message}`));
            }
          } else {
            const errText = Buffer.concat(errChunks).toString("utf8");
            if (!clientRes.destroyed) clientRes.end();
            this._failTurn(turn, Object.assign(new Error(`Claude Code API ${status}: ${redactSecrets(errText.slice(0, 2000)).slice(0, 500)}`), { status }));
          }
          resolve({ retry: false });
        });

        upRes.on("error", (err) => {
          clearTimeout(idleTimer);
          if (turn.controller.signal.aborted) return reject(err);
          // The provider already said why it refused: that is the answer, not the connection dropping after it.
          if (turn.state.error) return reject(streamEventError("Claude Code stream error", turn.state));
          // An HTTP refusal (4xx/5xx) whose body was cut off is still that refusal, with its status.
          const httpStatus = upRes.statusCode || 0;
          if (httpStatus >= 400) {
            const errText = typeof errChunks !== "undefined" ? Buffer.concat(errChunks).toString("utf8") : "";
            return reject(Object.assign(new Error(`Claude Code API ${httpStatus}: ${redactSecrets(errText.slice(0, 2000)).slice(0, 500)}`), { status: httpStatus, providerReply: true, cause: err }));
          }
          // A connection lost mid-reply is an outage, like a stream that just ends (`connectionLost`: the agent may ask
          // again when nothing was shown yet).
          reject(Object.assign(incompleteStreamError("Claude Code"), { cause: err, connectionLost: true, incompleteStream: false }));
        });
      });

      const onAbort = () => upReq.destroy(new Error("Turn aborted"));
      turn.controller.signal.addEventListener("abort", onAbort, { once: true });
      upReq.once("close", () => {
        clearTimeout(idleTimer);
        turn.controller.signal.removeEventListener("abort", onAbort);
      });
      upReq.on("error", reject);
      armIdle();
      upReq.end(bodyBuf);
    });
  }

  _succeedTurn(turn) {
    if (turn.settled) return;
    turn.settled = true;
    turn.cleanupSignal();
    turn.resolveDone({
      content: turn.state.blocks.filter(Boolean),
      stopReason: turn.state.stopReason,
      usage: turn.state.usage,
    });
  }

  _failTurn(turn, err) {
    if (turn.settled) return;
    turn.settled = true;
    turn.cleanupSignal();
    turn.rejectDone(err);
  }
}

export { applyDefaultCacheBreakpoints, capCacheBreakpoints };
