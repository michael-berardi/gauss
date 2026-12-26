# Security Policy

## Threat model

Gauss executes shell commands locally with your user account's permissions and has **no built-in sandbox or interactive command approval prompt**.

- Treat untrusted repositories as hostile code: run Gauss inside a container or VM whenever working on untrusted code.
- Gauss does not load a project's instruction or skill files itself; with `--provider claude-code`, Claude Code loads its own.
- Loopback servers (`claude-code` turn-relay and `agy` HTTP MCP bridge) bind strictly to `127.0.0.1` on ephemeral ports and authenticate MCP requests with a random per-session Bearer token.
- Release archives are verified against `SHA256SUMS` before atomic replacement.

## Reporting a vulnerability

Please open a private security advisory on GitHub or report details via the repository issue tracker without publishing exploit payloads publicly until a fix is released.
