import { execFileSync } from "node:child_process";
import { AgyAcpSession } from "./acp-session.js";
import { runAgyHeadless } from "./headless.js";

/**
 * Antigravity Compatibility Shim (Model Provider).
 *
 * Primary transport: `agy acp` with a minimal zero-native-tool bridge agent + loopback HTTP MCP
 * server exposing Gauss's single `bash` tool.
 * Fallback transport: `agy --input-format stream-json --output-format stream-json`
 * (selected via GAUSS_AGY_TRANSPORT=headless or if ACP fails to initialize).
 */

export function listAgyModels({ command = "agy", env = process.env } = {}) {
  const out = execFileSync(command, ["models"], {
    env,
    encoding: "utf8",
    timeout: 20_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !/^available/i.test(l));
}

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user") {
      if (typeof m.content === "string") return m.content;
      if (Array.isArray(m.content)) {
        return m.content.filter((b) => b?.type === "text").map((b) => b.text || "").join("\n");
      }
    }
  }
  return "";
}

export function createAgyProvider({ command, transport, env = process.env } = {}) {
  const agyBin = command || env.GAUSS_AGY_BIN || "agy";
  const mode = (transport || env.GAUSS_AGY_TRANSPORT || "acp").toLowerCase();

  let session = null;
  let headlessConvId = "";

  return {
    name: "agy",
    stateful: true,
    get contextWindow() { return session?.contextWindow || 0; },

    async complete({ systemPrompt, messages, tools, model, effort, cwd, signal, onDelta }) {
      if (mode === "headless") {
        const prompt = lastUserText(messages);
        const res = await runAgyHeadless({
          command: agyBin,
          model,
          effort,
          prompt,
          conversationId: headlessConvId,
          cwd,
          env,
          signal,
          onDelta,
        });
        if (res.conversationId) headlessConvId = res.conversationId;
        return { content: res.content, stopReason: res.stopReason, usage: res.usage };
      }

      // ACP mode: keep one session alive across turns; recreate cleanly if poisoned by a timeout/error
      if (session?.poisoned) {
        await session.close();
        session = null;
      }
      if (!session || session.closed) {
        session = new AgyAcpSession({ command: agyBin, env });
        await session.start({ model, effort, cwd, tools, systemPrompt, signal });
      }

      const delivered = session.deliverToolResults(messages);
      if (delivered === 0) {
        if (session.promptDonePromise) await session.waitUntilReady(signal);
        if (session.poisoned) {
          await session.close();
          session = new AgyAcpSession({ command: agyBin, env });
          await session.start({ model, effort, cwd, tools, systemPrompt, signal });
        }
        if (!session.promptInFlight) {
          session.beginPrompt(lastUserText(messages), { signal });
        }
      }
      return await session.nextStep({ onDelta, signal });
    },

    async close() {
      if (session) {
        await session.close();
        session = null;
      }
    },
  };
}
