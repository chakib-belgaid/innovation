<p align="center">
  <a href="https://innovation-w8lw.onrender.com/">
    <img src="docs/assets/banner.webp" alt="Innovation Engine — Deterministic Card-Game Kernel, SDK, and Server" width="100%" />
  </a>
</p>

<h1 align="center">Innovation Engine</h1>

<p align="center">
  A game-agnostic, deterministic card-game engine, card-authoring SDK, and authoritative HTTP + SSE + SQLite server written in TypeScript for <a href="https://bun.sh/">Bun</a>.
</p>

<p align="center">
  <a href="https://innovation-w8lw.onrender.com/">
    <img src="https://img.shields.io/badge/▶_Play_Online-innovation--w8lw.onrender.com-e7c873?style=for-the-badge&labelColor=131728" alt="Play Online" />
  </a>
  <a href="https://github.com/innovation-gift">
    <img src="https://img.shields.io/badge/Org-innovation--gift-4474a8?style=for-the-badge&labelColor=131728" alt="innovation-gift organization" />
  </a>
  <img src="https://img.shields.io/badge/Runtime-Bun_%2B_TypeScript-3e8e68?style=for-the-badge&labelColor=131728" alt="Bun and TypeScript" />
</p>

> [!NOTE]
> **Unofficial hobby project:** This is a personal, non-commercial hobby project and is **not affiliated in any way with Asmadi Games**, Carl Chudyk, or Board Game Arena.

This repository contains **zero card names, card text, or game-specific rule packs**. Game rules, card sets, and expansions live in external plugin packages loaded at runtime through the typed `PluginModule` / `PluginPack` contract.

## Packages

| Package | Path | Role |
|---|---|---|
| `@innovation/engine` | [`packages/engine`](packages/engine) | Pure, deterministic kernel: state machine, 256-bit ChaCha20 CSPRNG, plugin loader, conflict & config resolver, atomic action/decision resolver, and leak-safe view/event projector. Zero I/O, zero wall-clock access. |
| `@innovation/card-sdk` | [`packages/card-sdk`](packages/card-sdk) | Sandbox-pure card-authoring SDK (`CardCtx`, selection helpers, implementation predicates, `CARD_SDK_CODE_HASH`) plus build-time hashing utilities (`@innovation/card-sdk/tooling`). |
| `@innovation/server` | [`packages/server`](packages/server) | Authoritative Hono HTTP + SSE server with SQLite persistence, seat auth tokens, idempotent commands, restart rehydration, OpenAPI 3.1 spec (`GET /openapi.json`), and dynamic `PluginPack` loading. |

## How Engine, Card Database, and Plugins Interact

```mermaid
flowchart TB
  subgraph Build["Build Time — External Plugin Repo"]
    CardDB[("External Card Database (private SQLite / JSON: names, text, art, metadata)")]
    Export["Build-Time Export Script (strips names & text)"]
    CardsJSON["Text-Free cards.json (id, age, color, icons, effect metadata)"]
    SDK["@innovation/card-sdk (CardCtx, helpers, codeHash tooling)"]
    PluginPkg["Built PluginPack / PluginModule (manifest, handlers, cards.json, configSchema, codeHash)"]

    CardDB --> Export
    Export --> CardsJSON
    CardsJSON --> PluginPkg
    SDK -->|"author handlers & syncPluginCodeHash"| PluginPkg
  end

  subgraph Runtime["Runtime — This Repo"]
    Loader["@innovation/server Loader (PLUGIN_PACK / PLUGIN_MODULES)"]
    Server["@innovation/server (Hono HTTP, SSE, seat auth, idempotency)"]
    MatchDB[("Match SQLite DB (commands, open_resolutions, events, snapshots)")]
    Engine["@innovation/engine (pure kernel: loadRuleset, submit, answer, project, redactEvent)"]

    Loader -->|"PluginRegistry.fromPack()"| Server
    Server <-->|"persist & rehydrate"| MatchDB
    Server -->|"action / answer + ruleset"| Engine
    Engine -->|"committed / pending / voided + redacted views"| Server
  end

  subgraph Clients["Clients — Web UI / Bot / CLI"]
    ClientApp["Client App"]
    UICatalog["Optional Client Text & Art Catalog (keyed by cardId & prompt key)"]
    ClientApp -.->|"render names, text & art by cardId"| UICatalog
  end

  PluginPkg -->|"loaded via package.json exports"| Loader
  CardDB -.->|"exports localized text & art"| UICatalog
  ClientApp -->|"HTTP: POST /matches, /join, /commands, GET /matches/:id"| Server
  Server -->|"SSE: snapshot, redacted events, resync"| ClientApp
```

1. **Card database → plugins (build time only):** Keep card names, rules text, and art in an external catalog. Export text-free structural `cards.json` into each plugin, author handlers with `@innovation/card-sdk`, and bind handler digests with `syncPluginCodeHash()` (`@innovation/card-sdk/tooling`). Neither `@innovation/engine` nor `@innovation/server` reads the card database at runtime.
2. **Plugins → server (startup):** Build your external `PluginPack` (`createPluginPack()`) or `PluginModule` (`createPlugin()`) package and load it into `@innovation/server` via `PLUGIN_PACK` / `PLUGIN_MODULES` or `loadPluginPack()`.
3. **Server → engine (per command):** `@innovation/server` handles seat auth, `commandId` idempotency, SQLite persistence, and SSE fan-out, delegating all rule execution and per-seat redaction to `@innovation/engine`'s pure kernel (`loadRuleset`, `validateAction`, `submit`, `answer`, `project`, `redactEvent`).
4. **Clients ↔ server (+ optional UI catalog):** Clients send actions/answers over HTTP and receive redacted per-seat views and SSE events; human-readable card names, text, and localized prompt copy are resolved client-side by `cardId` and prompt key.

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

## Innovation Gift Ecosystem

Part of the [**`innovation-gift`**](https://github.com/innovation-gift) open-source fan ecosystem — [**Play Online**](https://innovation-w8lw.onrender.com/).

- [**`innovation-client`**](https://github.com/innovation-gift/innovation-client) — Browser tabletop UI (React, Bun, SSE, Web Audio, layered themes)
- [**`innovation-plugins`**](https://github.com/innovation-gift/innovation-plugins) — Base + 5 expansion ruleset plugins (`@innovation/card-sdk`)
- [**`innobot`**](https://github.com/innovation-gift/innobot) — PPO self-play RL harness and ONNX neural bot
- [**`innovation-online`**](https://github.com/innovation-gift/innovation-online) — Docker, Render, and Neon PostgreSQL hosting stack
- [**`innovation-player`**](https://github.com/innovation-gift/innovation-player) — Python CLI client and bot party simulator

## Disclaimer

**Unofficial hobby project — not affiliated with Asmadi Games.** _Innovation_ and _Innovation Ultimate_ are designed by Carl Chudyk and published by Asmadi Games. This repository is a personal, independent, non-commercial hobby project and is **not affiliated in any way with, sponsored by, or endorsed by Asmadi Games**, Carl Chudyk, Board Game Arena, or any other rights holder. Game rules, card names and related trademarks belong to their owners. The card database and artwork (`objects/`) are not distributed here. If you hold rights to this material and want something removed, [open an issue](../../issues) and it will be taken down.
