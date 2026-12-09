#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";

const manifestPath = process.argv[2];
if (!manifestPath) process.exit(2);

const tools = JSON.parse(await readFile(manifestPath, "utf8"));
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of lines) {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    continue;
  }
  let result = {};
  if (req.method === "initialize") {
    result = {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "gauss", version: "1.0.0" },
    };
  } else if (req.method === "tools/list") {
    result = { tools };
  } else if (req.method === "tools/call") {
    result = {
      isError: true,
      content: [{ type: "text", text: "Inert tool inventory: Gauss executes tools directly." }],
    };
  }
  if (req.id !== undefined) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
  }
}
