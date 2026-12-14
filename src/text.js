/** Cutting text without leaving half of an emoji behind: a lone surrogate makes the JSON of every later request invalid. */

export function headChars(text, n) {
  if (text.length <= n) return text;
  if (n <= 0) return "";
  const c = text.charCodeAt(n - 1);
  return text.slice(0, c >= 0xd800 && c <= 0xdbff ? n - 1 : n);
}

export function tailChars(text, n) {
  if (text.length <= n) return text;
  if (n <= 0) return "";
  const at = text.length - n;
  const c = text.charCodeAt(at);
  return text.slice(c >= 0xdc00 && c <= 0xdfff ? at + 1 : at);
}

/** Head slice bounded by UTF-8 byte length without splitting a code point or surrogate pair. */
export function headUtf8Bytes(text, maxBytes) {
  if (maxBytes <= 0 || !text) return "";
  if (text.length <= maxBytes && Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch, "utf8");
    if (bytes + n > maxBytes) break;
    bytes += n;
    end += ch.length;
  }
  return text.slice(0, end);
}

/** Tail slice bounded by UTF-8 byte length without splitting a code point or surrogate pair. */
export function tailUtf8Bytes(text, maxBytes) {
  if (maxBytes <= 0 || !text) return "";
  if (text.length <= maxBytes && Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let i = text.length;
  while (i > 0) {
    let step = 1;
    if (i >= 2) {
      const lo = text.charCodeAt(i - 1);
      const hi = text.charCodeAt(i - 2);
      if (lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff) step = 2;
    }
    const ch = text.slice(i - step, i);
    const n = Buffer.byteLength(ch, "utf8");
    if (bytes + n > maxBytes) break;
    bytes += n;
    i -= step;
  }
  return text.slice(i);
}
