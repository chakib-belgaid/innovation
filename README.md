# Innovation Engine

A game-agnostic, deterministic card-game engine, card-authoring SDK, and authoritative HTTP + SSE + SQLite server written in TypeScript for [Bun](https://bun.sh/).

This repository contains **zero card names, card text, or game-specific rule packs**. Game rules, card sets, and expansions live in external plugin packages loaded at runtime through the typed `PluginModule` / `PluginPack` contract.

## Packages

| Package | Path | Role |
|---|---|---|
| `@innovation/engine` | [`packages/engine`](packages/engine) | Pure, deterministic kernel: state machine, 256-bit ChaCha20 CSPRNG, plugin loader, conflict & config resolver, atomic action/decision resolver, and leak-safe view/event projector. Zero I/O, zero wall-clock access. |
| `@innovation/card-sdk` | [`packages/card-sdk`](packages/card-sdk) | Sandbox-pure card-authoring SDK (`CardCtx`, selection helpers, implementation predicates, `CARD_SDK_CODE_HASH`) plus build-time hashing utilities (`@innovation/card-sdk/tooling`). |
| `@innovation/server` | [`packages/server`](packages/server) | Authoritative Hono HTTP + SSE server with SQLite persistence, seat auth tokens, idempotent commands, restart rehydration, OpenAPI 3.1 spec (`GET /openapi.json`), and dynamic `PluginPack` loading. |

## Architecture Highlights

- **Atomic action transactions:** One confirmed player action plus every `ctx.choose()` decision inside it resolves as a single all-or-nothing transaction. Mid-chain suspensions keep committed state untouched and re-run deterministically from the action start; any fault or budget exhaustion voids the chain cleanly.
- **Data-only plugin contract:** Plugins declare zones, visibility (`all` / `owner` / `none`), card-back metadata (`backInfo`), stores, ops, actions, queries, exclusive rule slots, hooks, op/action interceptors, and query modifiers in static JSON manifests.
- **Layered JSON config & conflict resolution:** `plugin defaults <- preset <- match overrides`, validated against each plugin's JSON-Schema subset and hashed into `ruleset.hash` alongside plugin `codeHash` digests.
- **Server-side secrecy & replay integrity:** Hidden zones and events are redacted per seat before leaving the kernel; seeds stay secret until match completion; SSE streams use monotonic `streamSeq` IDs with automatic `resync` on voided chains.

## Quick Start

Requires [Bun](https://bun.sh/) `>= 1.2`.

```bash
bun install
bun run build
bun run hash:card-sdk --check
bun run typecheck
bun test
```

## Running the Server with External Plugins

`@innovation/server` loads external built plugin packs or individual plugin modules via environment variables (strictly resolving `package.json` `exports["."]` — or `main` when `exports` is absent — never raw `src/`):

```bash
# Load a multi-plugin pack (exports createPluginPack(): PluginPack)
PLUGIN_PACK=/path/to/my-plugin-pack PORT=3000 DB_PATH=./matches.sqlite \
  bun run packages/server/dist/cli.js

# Or load comma-separated single plugin modules (each exports createPlugin(): PluginBundle)
PLUGIN_MODULES=/path/to/core-plugin,/path/to/expansion-plugin PORT=3000 \
  bun run packages/server/dist/cli.js
```

Programmatic usage:

```ts
import { loadPluginPack, PluginRegistry, startHttpServer } from "@innovation/server";

const pack = await loadPluginPack("/path/to/my-plugin-pack");
const registry = PluginRegistry.fromPack(pack);
const running = await startHttpServer({ port: 3000, dbPath: "./matches.sqlite", registry });
```

### Server Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PLUGIN_PACK` | — | Local directory or package specifier exporting `createPluginPack()` |
| `PLUGIN_MODULES` | — | Comma-separated local directories or specifiers exporting `createPlugin()` |
| `PORT` | `3000` | HTTP listen port (`0` for ephemeral port) |
| `HOST` | `127.0.0.1` | Bind hostname |
| `DB_PATH` | `./innovation.sqlite` | SQLite database path |
| `SSE_KEEP_ALIVE_MS` | `15000` | SSE keep-alive interval in ms (`0` to disable) |
| `MAX_CACHED_MATCHES` | — | Optional in-memory LRU cache cap for active matches |
| `MAX_BODY_BYTES` | — | Optional request body size cap in bytes |
| `IDLE_TIMEOUT` | `0` | Bun HTTP idle timeout in seconds (`0` disables timeout for long-lived SSE) |

## Documentation

- [Plugin Author Guide](docs/plugin-author-guide.md) — full manifest, visibility, interception, config, and `CardCtx` contract (verified by automated tests).
- [Architecture Overview](docs/architecture/overview.md) — kernel execution model, conflict resolution, server persistence/SSE protocol, and sandbox boundary.
- [QuickJS Sandbox Spike Report](docs/reports/phase5-quickjs-spike.md) — reproducible Go/No-Go benchmark (`scripts/spike-quickjs.ts`) explaining why the guest VM runtime is currently parked.
