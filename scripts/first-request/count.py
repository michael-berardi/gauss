#!/usr/bin/env python3
"""Counts what each agent sent before the user's first word: count.py <folder of server.mjs>. Needs tiktoken."""
import glob, json, re, sys
import tiktoken

encode = tiktoken.get_encoding("o200k_base")
count = lambda text: len(encode.encode(text, disallowed_special=()))


def words(x) -> str:
    if isinstance(x, str): return x
    if isinstance(x, list): return "\n".join(words(i) for i in x)
    return words(x.get("text") or x.get("content") or "") if isinstance(x, dict) else ""


best = {}
for path in sorted(glob.glob(sys.argv[1] + "/*.json")):
    try: body = json.loads(json.load(open(path))["body"])
    except ValueError: continue  # a request without a body
    messages = body.get("messages") or body.get("input") or []
    # Codex sends its tools inside the first message.
    tools = (body.get("tools") or []) + [t for m in messages if isinstance(m, dict) for t in m.get("tools") or []]
    row = {
        "instructions": count(words(body.get("system") or body.get("instructions") or "") + "\n".join(words(m) for m in messages if isinstance(m, dict) and m.get("role") in ("system", "developer"))),
        "tools": count(json.dumps(tools, ensure_ascii=False)) if tools else 0,
        "messages": count("\n".join(words(m) for m in messages if not (isinstance(m, dict) and m.get("role") in ("system", "developer")))),
    }
    name = re.search(r"([^/]+)-\d+\.json$", path)[1]
    # An agent may ask for a title or a check first: its largest request is the one that does the work.
    if name not in best or sum(row.values()) > sum(best[name].values()): best[name] = row
for name, row in sorted(best.items(), key=lambda i: sum(i[1].values())): print(f"{name:10} {sum(row.values()):6}  " + "  ".join(f"{k} {v}" for k, v in row.items()))
