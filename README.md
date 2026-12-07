# Lagrange

Custom local Electron frontend + Bun daemon for Google Antigravity powered by unmodified `agy acp`.

## Architecture

- **`packages/shared`** — Protocol types, monotonic `seq` WebSocket event schema, and side-by-side unified diff parser.
- **`packages/daemon`** — Persistent local Bun HTTP + WebSocket daemon (`127.0.0.1:4555`, bearer token in `~/.lagrange/daemon.json`), `bun:sqlite` event log, `agy acp --stdio --dangerously-skip-permissions` session manager, and multi-repo git discovery (depth 3 + `git submodule status --recursive`).
- **`packages/desktop`** — Thin Electron shell + Bun-bundled React UI. Auto-starts/attaches to the background daemon on launch.

## Running

```powershell
bun install
bun run dev           # Build desktop + launch Lagrange (auto-starts daemon)
bun run daemon        # Run daemon manually in foreground
bun run daemon:mock   # Run daemon in deterministic mock ACP mode
bun test              # Run unit + integration tests
bun run typecheck     # TypeScript check across all packages
```
