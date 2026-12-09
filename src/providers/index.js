import { createAnthropicProvider } from "./anthropic.js";
import { createOpenAiChatProvider, createOpenAiResponsesProvider } from "./openai.js";
import { createGeminiProvider } from "./gemini.js";
import { createClaudeCodeProvider } from "./claude-code/index.js";
import { createAgyProvider } from "./agy/index.js";

export const SUPPORTED_PROVIDERS = Object.freeze([
  "anthropic",
  "openai",
  "openai-chat",
  "gemini",
  "claude-code",
  "agy",
  "antigravity",
]);

export function createProvider(name, opts = {}) {
  const key = String(name || "").trim().toLowerCase();
  switch (key) {
    case "anthropic":
      return createAnthropicProvider(opts);
    case "openai":
      return createOpenAiResponsesProvider(opts);
    case "openai-chat":
    case "openai-compatible":
      return createOpenAiChatProvider(opts);
    case "gemini":
      return createGeminiProvider(opts);
    case "claude-code":
    case "claude":
      return createClaudeCodeProvider(opts);
    case "agy":
    case "antigravity":
      return createAgyProvider(opts);
    default:
      throw new Error(
        `Unknown provider "${name}". Supported providers: ${SUPPORTED_PROVIDERS.join(", ")}.`,
      );
  }
}
