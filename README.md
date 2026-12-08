# Lagrange

Custom local Electron frontend + Bun daemon for Google Antigravity powered by unmodified `agy acp`.

## Architecture

- **`packages/shared`** — Protocol types, monotonic `seq` WebSocket event schema, and side-by-side unified diff parser.
- **`packages/daemon`** — Persistent local Bun HTTP + WebSocket daemon (`127.0.0.1:4555`, or `0.0.0.0:4555` with `--lan`, bearer token in `~/.lagrange/daemon.json`), `bun:sqlite` event log, `agy acp --stdio --dangerously-skip-permissions` session manager, and multi-repo git discovery (depth 3 + `git submodule status --recursive`).
- **`packages/ui`** — Shared React UI, `LagrangeClient`, `PlatformAdapter` abstraction, and responsive desktop/mobile styles.
- **`packages/desktop`** — Thin Electron shell wrapping `@lagrange/ui`. Auto-starts/attaches to the background daemon on launch.
- **`packages/mobile`** — Capacitor Android shell wrapping `@lagrange/ui` to connect to the desktop daemon over LAN.

## Running

```powershell
bun install
bun run dev           # Build desktop + launch Lagrange (auto-starts daemon)
bun run daemon        # Run daemon manually in foreground (localhost only)
bun run daemon:lan    # Run daemon bound to 0.0.0.0 for LAN mobile access
bun run daemon:mock   # Run daemon in deterministic mock ACP mode
bun run build:mobile  # Build mobile web bundle
bun run mobile:sync   # Build mobile web bundle + sync Capacitor Android project
bun test              # Run unit + integration tests
bun run typecheck     # TypeScript check across all packages
```
