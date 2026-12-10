/** The plain text of a user or assistant message. */
export function messageText(m) {
  if (typeof m?.content === "string") return m.content;
  if (!Array.isArray(m?.content)) return "";
  return m.content.filter((b) => b?.type === "text").map((b) => b.text || "").join("\n");
}
