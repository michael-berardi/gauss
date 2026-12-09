# Security Policy

## Threat model

Gauss executes shell commands locally with your user account's permissions and has **no built-in sandbox or interactive command approval prompt**.

- Treat untrusted repositories as hostile code: run Gauss inside a container or VM whenever working on untrusted code.
- Repository instruction and skill files (`AGENTS.md`, `CLAUDE.md`, `.claude/skills/`, `.gemini/skills/`) are never loaded unless you explicitly trust the directory with `gauss trust <dir>` (and are always disabled under `--bare`).
- Loopback servers (`claude-code` turn-relay and `agy` HTTP MCP bridge) bind strictly to `127.0.0.1` on ephemeral ports, reject browser `Origin` headers, and authenticate MCP requests using a per-session 32-byte random Bearer token compared in constant time via SHA-256 + `crypto.timingSafeEqual`.
- Release archives are verified against `SHA256SUMS` before atomic replacement.

## Reporting a vulnerability

Please open a private security advisory on GitHub or report details via the repository issue tracker without publishing exploit payloads publicly until a fix is released.
