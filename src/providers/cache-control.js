/**
 * Anthropic Messages API accepts at most 4 `cache_control` blocks per request.
 * Enforces the cap while keeping static prefixes (system + tools) and the newest
 * conversation turn cached for maximal prompt-cache reuse.
 */

export const MAX_CACHE_BREAKPOINTS = 4;

function isObj(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function* contentBlocks(content) {
  if (!Array.isArray(content)) return;
  for (const item of content) {
    if (!isObj(item)) continue;
    if (item.type === "tool_result" && Array.isArray(item.content)) {
      for (const nested of item.content) {
        if (isObj(nested)) yield nested;
      }
    }
    yield item;
  }
}

export function collectCacheBreakpoints(payload) {
  const found = [];
  for (const tool of Array.isArray(payload.tools) ? payload.tools : []) {
    if (isObj(tool) && tool.cache_control) found.push({ block: tool, kind: "tools" });
  }
  for (const block of Array.isArray(payload.system) ? payload.system : []) {
    if (isObj(block) && block.cache_control) found.push({ block, kind: "system" });
  }
  for (const msg of Array.isArray(payload.messages) ? payload.messages : []) {
    if (!isObj(msg)) continue;
    for (const block of contentBlocks(msg.content)) {
      if (block.cache_control) found.push({ block, kind: "message" });
    }
  }
  return found;
}

export function capCacheBreakpoints(payload, maxBreakpoints = MAX_CACHE_BREAKPOINTS) {
  const markers = collectCacheBreakpoints(payload);
  let remaining = markers.length;
  let dropped = 0;

  const drop = (marker) => {
    if (!marker || remaining <= maxBreakpoints) return;
    delete marker.block.cache_control;
    remaining -= 1;
    dropped += 1;
  };

  // Oldest message markers first, then tools, then earlier system blocks; the newest message and the last system block go last
  const of = (kind) => markers.filter((x) => x.kind === kind);
  const messages = of("message");
  const system = of("system");
  for (const m of [...messages.slice(0, -1), ...of("tools"), ...system.slice(0, -1), messages.at(-1), system.at(-1)]) drop(m);
  return { remaining, dropped };
}

export function applyDefaultCacheBreakpoints(payload, ttl) {
  // Respect an existing 1h TTL (e.g. Claude Code's system blocks) so a 5m block never precedes a 1h block
  const existingTtl = ttl
    || (Array.isArray(payload.system) && payload.system.find((b) => b?.cache_control?.ttl)?.cache_control?.ttl)
    || undefined;
  const cc = existingTtl ? { type: "ephemeral", ttl: existingTtl } : { type: "ephemeral" };

  if (Array.isArray(payload.tools) && payload.tools.length > 0) {
    payload.tools[payload.tools.length - 1].cache_control = { ...cc };
  }
  if (Array.isArray(payload.system) && payload.system.length > 0) {
    payload.system[payload.system.length - 1].cache_control = { ...cc };
  }
  if (Array.isArray(payload.messages) && payload.messages.length > 0) {
    // Pin the newest user/tool_result message so every subsequent turn reads the entire prefix from cache, and the one
    // before it, where the previous request was pinned: the API looks back only 20 blocks for a cached prefix, so a step
    // with many parallel calls would otherwise find nothing and pay for the whole conversation again.
    let pinned = 0;
    for (let i = payload.messages.length - 1; i >= 0 && pinned < 2; i--) {
      const m = payload.messages[i];
      if (m?.role === "user" && Array.isArray(m.content) && m.content.length > 0) {
        const lastBlock = m.content[m.content.length - 1];
        if (isObj(lastBlock)) {
          lastBlock.cache_control = { ...cc };
          pinned += 1;
        }
      }
    }
  }
  return capCacheBreakpoints(payload);
}
