/**
 * Incremental readers for streamed responses. Text arrives in arbitrary pieces; each character is scanned once, however
 * many pieces one line takes (a large frame in small chunks must not be searched from its start again for each of them).
 */

const stripCr = (line) => (line.endsWith("\r") ? line.slice(0, -1) : line);

/** Calls `onLine` for every completed line; `end()` hands over a last line that had no newline. */
export function createLineReader(onLine) {
  let parts = [];
  const take = (tail) => {
    if (!parts.length) return tail;
    parts.push(tail);
    const line = parts.join("");
    parts = [];
    return line;
  };
  return {
    push(text) {
      let start = 0;
      for (let nl = text.indexOf("\n"); nl >= 0; nl = text.indexOf("\n", start)) {
        const line = take(text.slice(start, nl));
        start = nl + 1;
        onLine(stripCr(line));
      }
      if (start < text.length) parts.push(start ? text.slice(start) : text);
    },
    end() {
      if (parts.length) onLine(stripCr(take("")));
    },
  };
}

/** Server-sent events: calls `onData` with each event's payload. `end()` also delivers one whose closing blank line never came. */
export function createSseReader(onData) {
  let data = [];
  const dispatch = () => {
    if (!data.length) return;
    const payload = data.length === 1 ? data[0] : data.join("\n");
    data = [];
    onData(payload);
  };
  const lines = createLineReader((line) => {
    if (!line) dispatch();
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  });
  return {
    push: lines.push,
    end() { lines.end(); dispatch(); },
  };
}
