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
