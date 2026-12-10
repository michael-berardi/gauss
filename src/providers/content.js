/** Message content as every provider reads it. Transcripts are hand-editable, so a plain string is as good as a block list. */

export function contentBlocks(content) {
  if (Array.isArray(content)) return content.filter((p) => p && typeof p === "object");
  return content == null || content === "" ? [] : [{ type: "text", text: String(content) }];
}

export function toolText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === "string" ? p : p?.type === "text" ? String(p.text ?? "") : "")).filter(Boolean).join("\n");
  }
  if (content == null) return "";
  return typeof content === "object" ? JSON.stringify(content) : String(content);
}

/**
 * A request body. Half of a split emoji (a lone surrogate) is valid in a JavaScript string but not in the JSON most APIs
 * accept, and one in the conversation would fail every later request of it.
 */
export function toJsonBody(payload) {
  const body = JSON.stringify(payload);
  if (!body.includes("\\ud")) return body; // JSON.stringify escapes only lone ones
  return JSON.stringify(payload, (_key, v) => (typeof v === "string" ? v.toWellFormed() : v));
}
