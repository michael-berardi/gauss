import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  DEFAULT_CONTEXT_WINDOW,
  GaussAgent,
  contextWindowsCachePath,
  loadConfig,
  lookupModelContextWindow,
  recordLearnedContextWindow,
  resolveModelContextWindow,
} from "../src/index.js";
import { runInteractive } from "../src/interactive.js";

function makeEnv(t) {
  const root = mkdtempSync(join(tmpdir(), "gauss-ctx-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    HOME: root,
    GAUSS_CONFIG_DIR: join(root, "config"),
    GAUSS_CACHE_DIR: join(root, "cache"),
    GAUSS_DATA_DIR: join(root, "data"),
  };
  mkdirSync(join(root, ".pi", "agent", "agy"), { recursive: true });
  mkdirSync(env.GAUSS_CONFIG_DIR, { recursive: true });
  mkdirSync(env.GAUSS_CACHE_DIR, { recursive: true });
  return { root, env };
}

test("default unconfigured context window is 1M, not 200k", (t) => {
  const { env } = makeEnv(t);
  assert.equal(DEFAULT_CONTEXT_WINDOW, 1_000_000);
  const cfg = loadConfig(env);
  assert.equal(cfg.contextWindow, 1_000_000);
  assert.equal(cfg.explicitContextWindow, false);

  const res = resolveModelContextWindow({ provider: "anthropic", model: "unlisted-model-x", config: cfg, env });
  assert.deepEqual(res, { contextWindow: 1_000_000, explicit: false });
});

test("resolves exact on-file context windows from models.json, models-store.json, and agy probe cache", (t) => {
  const { root, env } = makeEnv(t);

  writeFileSync(join(root, ".pi", "agent", "models.json"), JSON.stringify({
    providers: {
      local: {
        baseUrl: "http://127.0.0.1:8089/v1",
        models: [{ id: "local-alpha", contextWindow: 262_144 }],
      },
      "custom-router": {
        baseUrl: "https://router.example.test/v1",
        models: [{ id: "model-fast", contextWindow: 128_000 }],
      },
      "openai-codex": {
        models: [{ id: "model-codex", contextWindow: 1_050_000 }],
      },
    },
  }));

  writeFileSync(join(root, ".pi", "agent", "models-store.json"), JSON.stringify({
    "claude-code": {
      models: [
        { id: "model-big", contextWindow: 1_000_000 },
        { id: "model-small", contextWindow: 200_000 },
      ],
    },
    "other-router": {
      models: [{ id: "model-small", contextWindow: 1_000_000 }],
    },
    agy: {
      models: [
        { id: "model-neon-high", contextWindow: 1_048_576 },
        { id: "model-neon-medium", contextWindow: 200_000 },
      ],
    },
  }));

  writeFileSync(join(root, ".pi", "agent", "agy", "models-cache.json"), JSON.stringify({
    version: 1,
    contextWindows: {
      "/usr/local/bin/agy": { "model-neon-high": 1_048_576 },
    },
  }));

  // Exact provider match beats cross-provider entries with the same model ID
  assert.equal(lookupModelContextWindow({ provider: "claude-code", model: "model-small", env }), 200_000);
  assert.equal(lookupModelContextWindow({ provider: "claude-code", model: "model-big", env }), 1_000_000);

  // Matching by baseUrl disambiguates generic openai-chat routes
  assert.equal(
    lookupModelContextWindow({ provider: "openai-chat", baseUrl: "http://127.0.0.1:8089/v1/", model: "local-alpha", env }),
    262_144,
  );
  assert.equal(
    lookupModelContextWindow({ provider: "openai-chat", baseUrl: "https://router.example.test/v1", model: "model-fast", env }),
    128_000,
  );

  // Alias match (openai -> openai-codex)
  assert.equal(lookupModelContextWindow({ provider: "openai", model: "model-codex", env }), 1_050_000);

  // Effort-suffixed probe cache matches both exact effort and sibling effort on the same base model
  assert.equal(lookupModelContextWindow({ provider: "agy", model: "model-neon", effort: "high", env }), 1_048_576);
  assert.equal(lookupModelContextWindow({ provider: "agy", model: "model-neon", effort: "medium", env }), 1_048_576);
});

test("explicit CLI, env, and per-model config overrides pin contextWindow ahead of catalog files", (t) => {
  const { root, env } = makeEnv(t);
  writeFileSync(join(root, ".pi", "agent", "models-store.json"), JSON.stringify({
    "claude-code": { models: [{ id: "model-big", contextWindow: 1_000_000 }] },
  }));

  const cfg = {
    contextWindow: 1_000_000,
    explicitContextWindow: false,
    models: { "model-big": { contextWindow: 512_000 } },
  };
  assert.deepEqual(
    resolveModelContextWindow({ provider: "claude-code", model: "model-big", config: cfg, env }),
    { contextWindow: 512_000, explicit: true },
  );
  assert.deepEqual(
    resolveModelContextWindow({ provider: "claude-code", model: "model-big", explicit: 300_000, config: cfg, env }),
    { contextWindow: 300_000, explicit: true },
  );
  assert.deepEqual(
    resolveModelContextWindow({ provider: "claude-code", model: "model-big", env: { ...env, GAUSS_CONTEXT_WINDOW: "400000" } }),
    { contextWindow: 400_000, explicit: true },
  );
});

test("GaussAgent learns provider-reported contextWindow and persists it bounded for future startups", async (t) => {
  const { env } = makeEnv(t);
  const cwd = mkdtempSync(join(tmpdir(), "gauss-cwd-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const provider = {
    name: "claude-code",
    async complete() {
      return {
        content: [{ type: "text", text: "ok" }],
        usage: { input: 10, output: 5, contextWindow: 1_048_576 },
      };
    },
  };

  const agent1 = new GaussAgent({
    provider,
    model: "model-learned",
    cwd,
    persistSession: true,
    explicitContextWindow: false,
    env,
  });
  assert.equal(agent1.contextWindow, 1_000_000);
  await agent1.runTurn("hi");
  assert.equal(agent1.contextWindow, 1_048_576);

  // Persisted to cache; next startup knows 1,048,576 immediately before turn 1
  const cacheFile = contextWindowsCachePath(env);
  const saved = JSON.parse(readFileSync(cacheFile, "utf8"));
  assert.equal(saved.windows["claude-code/model-learned"].contextWindow, 1_048_576);

  const agent2 = new GaussAgent({
    provider,
    model: "model-learned",
    cwd,
    persistSession: false,
    explicitContextWindow: false,
    env,
  });
  assert.equal(agent2.contextWindow, 1_048_576);

  // Unchanged write is a no-op
  assert.equal(recordLearnedContextWindow({ provider: "claude-code", model: "model-learned", contextWindow: 1_048_576, env }), false);
});

test("/model switches immediately to the target model's on-file contextWindow", async (t) => {
  const { root, env } = makeEnv(t);
  writeFileSync(join(root, ".pi", "agent", "models-store.json"), JSON.stringify({
    anthropic: {
      models: [
        { id: "model-small", contextWindow: 200_000 },
        { id: "model-mega", contextWindow: 2_000_000 },
      ],
    },
  }));
  const cwd = mkdtempSync(join(tmpdir(), "gauss-switch-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const agent = new GaussAgent({
    provider: { name: "anthropic", async complete() { return { content: [{ type: "text", text: "ok" }], usage: {} }; } },
    model: "model-mega",
    cwd,
    persistSession: false,
    explicitContextWindow: false,
    env,
  });
  assert.equal(agent.contextWindow, 2_000_000);

  const input = new PassThrough();
  const output = new PassThrough();
  const done = runInteractive({
    agent,
    opts: { provider: "anthropic", contextWindow: 1_000_000, explicitContextWindow: false },
    input,
    output,
    env: { ...env, NO_COLOR: "1" },
  });
  input.end("/model anthropic model-small\n");
  await done;
  assert.equal(agent.contextWindow, 200_000);
});
