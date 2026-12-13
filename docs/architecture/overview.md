# Architecture — Engine, Card SDK, and Server

Status: Core kernel, plugin interception/query/visibility contracts, HTTP+SSE+SQLite server, hardening suites, and sandbox prep (QuickJS spike → NO-GO; VM runtime parked) implemented and verified. Game-specific plugins live in external repositories loaded through `@innovation/engine`'s `PluginPack` / `PluginModule` contract.

## Decisions

| Decision | Detail |
|---|---|
| Greenfield kernel | New kernel from scratch. The existing engine is kept only as a test oracle, then deleted |
| Stack | TypeScript on Bun for kernel, server and plugins (A1) |
| Atomic chains | One confirmed action and every decision inside it form a single transaction; no undo (A5) |
| Sandbox | The plugin interface is sandbox-ready from day one; the sandbox runtime is an optional last phase (A6) |

## Context

This repository houses the game-agnostic kernel (`@innovation/engine`), shared card-authoring SDK (`@innovation/card-sdk`), and authoritative HTTP + SSE + SQLite server (`@innovation/server`). Game rules, card sets, and expansions are packaged externally as data-only plugins so the core engine contains zero card text, card names, or game-specific identifiers.

---

## A1. Stack: TypeScript on Bun, end to end

| Reason | Detail |
|---|---|
| Card logic is the bulk of plugin authoring and benefits from TypeScript | Plugins ship typed linear handlers built on `@innovation/card-sdk` and `@innovation/engine` |
| A sandbox needs an embeddable guest language. With JS as both host and guest, one plugin bundle runs natively (trusted) or inside a guest VM (sandboxed) | `quickjs-emscripten` lists Bun support, a memory limit and an interrupt hook; Figma moved its plugin sandbox to QuickJS-in-WebAssembly in 2019 |
| Performance is not a constraint | Turn-based; a game is a few hundred commands |

**Strongest counter-argument.** A Rust host with Wasmtime has documented deterministic fuel metering and hard linear-memory bounds [web]. The Phase 5a spike (`docs/reports/phase5-quickjs-spike.md`) tested `quickjs-emscripten@0.32.0` under Bun `1.3.14` and returned **NO-GO**: while interrupt-counter fuel determinism and synchronous cross-VM unwinding passed, `malloc_usable_size unavailable` bypassed `setMemoryLimit` (allowing 1.18 GB permanent WASM linear-memory bloat on a 4 MB cap) and missing bytecode serialization pushed 705-card fresh-VM `legal`/`visibility` p95 past 20 ms. The data-only plugin interface (§A6) keeps both future runtimes open: a custom QuickJS-NG binding with real allocator accounting + bytecode caching, or a Rust + Wasmtime host.

## A2. Shape

```
client ──POST command──▶ SERVER ──resolve──▶ KERNEL (pure, deterministic) ◀──load── PLUGINS
client ◀──SSE (redacted)── auth · idempotency · store · fan-out            core │ expansions │ fan-made
```

| Package | Holds |
|---|---|
| `packages/engine` | Game-agnostic kernel: state, CSPRNG, plugin loader, registries, resolver, view projector, config/conflict resolver. No I/O, no clock |
| `packages/card-sdk` | Sandbox-pure card-authoring SDK (`CardCtx`, selection helpers, `codeHash` build tooling) |
| `packages/server` | Hono app, seats/auth, command pipeline, SQLite store, SSE hub, notifier port, plugin pack loader |

Game plugins and expansion packs live in external packages outside this repository and are loaded dynamically by `@innovation/server` (`loadPluginPack` / `PLUGIN_PACK` / `PLUGIN_MODULES`).

## A3. Plugin contract

A plugin is **a declarative manifest plus named handler functions**. The manifest is data, so the kernel can compute conflicts and visibility without running plugin code, and a human can review what a fan-made plugin touches.

```jsonc
// plugin.json — manifest declaration fields
{
  "id": "expansion_a", "version": "0.1.0", "engineApi": "^0.1", "requires": ["core"],
  "zones":     [{ "id": "reserve", "owner": "seat", "keyed": false, "cards": "owner", "count": "all" }],
  "store":     [{ "id": "flagged", "scope": "seat", "visibility": "all", "initial": [] }],
  "ops":       [{ "id": "stash", "handler": "opStash" }],
  "actions":   [{ "id": "claim_bonus", "handler": "actClaimBonus" }],
  "setup": "setup",                                                                 // additive: every plugin's setup runs, in plugins order
  "legal": "legal",                                                                 // additive: every plugin contributes candidate actions; filtered via "legalFilter"
  "slots":     [{ "id": "expansion_a.reserveLimit", "handler": "slotLimit" }],      // exclusive slots it defines
  "overrides": [{ "slot": "draw.selectDeck", "handler": "selectDeck" }],            // another plugin's slot it replaces
  "hooks":     [{ "id": "expansion_a.onPlay", "point": "playTriggers", "handler": "onPlay" }], // id = "<plugin id>.<name>"
  "interceptors":       [{ "id": "expansion_a.altDraw", "op": "draw", "stage": "instead", "handler": "intAltDraw", "optional": true }],
  "actionInterceptors": [{ "id": "expansion_a.claimReserve", "action": "claim", "stage": "instead", "handler": "actClaimReserve" }],
  "queries":            [{ "id": "core.scoreTotal", "handler": "qScoreTotal" }],
  "modifiers":          [{ "id": "expansion_a.bonusScore", "query": "core.scoreTotal", "handler": "modBonusScore" }]
}
```

Any other manifest field is `PLUGIN_LOAD {reason: "invalid_manifest", plugin, field}`, so a misspelling never loads as if absent. The bundle also carries `config` (from `config.json`), `configSchema` (from `config.schema.json`, required when `config` is set; see A7), and an optional `codeHash` (hashed into `ruleset.hash` so silent handler edits never keep the same ruleset hash). Phase 1 enforced a single `legal` handler and recorded slot winners and hook order without runtime dispatch; Phase 2 activates the full contract below:

- **Additive + gated `legal`, `validateAction`, and `resolve()` enforcement:** `legal` is additive across plugins (requiring array returns). After collecting each plugin's candidate actions, the kernel runs the read-only hook point `"legalFilter"` (`{ seat, actions } → { actions }`, ordered by `conflicts.order.legalFilter`) so expansions can gate turns (e.g. a mandatory free action) or append extended action variants. `"legalFilter"` is enforced in both read-only `validateAction()` (alongside `ActionDecl.validate` and `instead` `ActionInterceptorDecl.validate`, falling back to exact `dataEqual` against `legalActions`) and inside `resolve()` before executing any action, so gated-out actions cannot bypass the filter via direct submission.
- **Op & action interception:** `interceptors` (`op`) and `actionInterceptors` (`action`) support `stage: "instead" | "before" | "after"` and `optional?: boolean` (default `false`; `optional: true` skips silently when the target op/action belongs to an unloaded plugin). Order follows `conflicts.order["op:<op>:<stage>"]` / `conflicts.order["action:<action>:<stage>"]`, else plugins order. All stages receive `Ctx` (not `OpCtx`), so they mutate only through named ops and may call `ctx.choose()`. Op `instead` handlers return `{ action: "pass" } | { action: "modify", args } | { action: "replace", result } | { action: "cancel", result }`; `"replace"` and `"cancel"` short-circuit remaining stages. Action `instead` handlers support `pass | modify | replace` only (`"cancel"` is disallowed with `INVALID_INTERCEPTOR_RESULT` to prevent silent no-op version bumps; refuse actions via `ctx.reject()`). Re-entrancy counts against `budgets.depth` and total handler invocations count against `budgets.calls`.
- **Strict load validation & primitive ownership:** `loadRuleset()` validates all manifest section shapes, zone/store enum & boolean fields, required handler names, and `typeof bundle.handlers[name] === "function"` (raising `PLUGIN_LOAD`, never raw `TypeError` or silent `undefined`). `setStore` and `setAttr` enforce `decl.plugin === plugin` (`OP_NOT_ALLOWED { reason: "not_owner" }`); cross-plugin state changes must go through the owning plugin's named ops.
- **Queries, slots, hooks, and card ownership on `Ctx`:**
  - `ctx.query<T>(id, input)`: runs the query's defining handler, then pipes `{ input, value }` through `modifiers` (ordered by `conflicts.order["query:<id>"]`, else plugins order). Strictly read-only (`allowOps: false, allowChoices: false`).
  - `ctx.slot<T>(slotId, input)`: dispatches to the resolved slot winner in `ruleset.slots`.
  - `ctx.hook(point, input)` / `ctx.reduceHook<T>(point, input, initial)`: dispatches `ruleset.hooks.get(point)` in resolved order.
  - `ctx.cardOwner(cardId): string`: returns the plugin id that registered `cardId`, so `base`'s dogma/self-execute dispatches expansion cards without hardcoding `"base"`.
- **Leak-safe redaction, card backs, & dynamic visibility:** `redactEvent(event, viewer)` returns `Frozen<RedactedEvent> | null` (`null` = omit from viewer's stream) and strips raw `KernelState.eventSeq` so viewers cannot infer the count of omitted hidden events (sequencing belongs to server `streamSeq`): `op` events are always `null`; `store`/`attr` are `null` outside `visibleTo`; `move` redacts `from` and `to` independently (`fromKnownTo`/`toKnownTo`) so a hidden keyed endpoint never leaks when paired with a public endpoint, and returns `null` when neither is visible; `shuffle` is `null` outside `visibleTo`; `OpCtx.reveal(card, pile, audience?: "all" | Seat[])` (default `"all"`) is `null` outside `visibleTo`. Zones may declare optional `backInfo?: Visibility` and `backFields?: string[]` to expose card-back metadata (`PileView.backs`, `RedactedEvent.back`) when faces are hidden. An optional read-only hook point `"visibility"` (optionally zone-scoped via `HookDecl.zones`) evaluated by `project()` and `pileAudiences()` returns `{ cards?: boolean, count?: boolean }` to handle temporary visibility changes (such as temporarily shared hands or config-driven zone visibility); widening beyond static zone visibility requires an explicit grant in sandboxed mode.
- **Core plugin decoupling:** Core game plugins define their own rule slots, queries, lifecycle hooks, per-action `validate` handlers, and a deterministic source-tree `codeHash`, while the kernel remains 100% game-agnostic.

Six extension points:

| # | Point | Purpose | Example |
|---|---|---|---|
| 1 | Content | cards, icons, zones, milestones | custom per-seat zone `reserve` |
| 2 | Actions | new action types; extra fields on existing ones | custom action `claim_bonus` |
| 3 | Operations | every mutation is a named op run through `instead → before → apply → after` | replacement / trigger interceptors |
| 4 | Queries | derived values through a modifier chain (`iconCount`, `scoreTotal`, `drawAge`, `achieveCost`…) | passive score or cost modifiers |
| 5 | Lifecycle hooks | setup, turnStart, playTriggers, victoryCheck… | turn-end / action triggers |
| 6 | Views | each zone declares who sees it; undeclared = nobody | owner-only or hidden zones |

Points 3–5 are **additive** (many handlers, deterministic order). **Rule slots** are **exclusive** (one implementation), declared by a core plugin in its `slots` field and optionally overridden by expansions.

Card code is plain linear code against one capability object:

```ts
// illustrative, not a real card
export function effect(ctx) {
  const drawn = ctx.draw(ctx.me, 2);
  const [pick] = ctx.choose({ prompt: "score_one", from: ctx.hand(ctx.me), min: 0, max: 1 });
  if (pick) ctx.score(ctx.me, pick);
}
```

## A4. Conflicts (requirements 6 + 8)

Resolved once at match creation by `loadRuleset(bundles, { preset, match })`, from manifests and config, never mid-game. The `bundles` array is the plugins array: it sets load order (a `requires` target must come first) and the default hook order.

| Situation | Behaviour |
|---|---|
| One plugin overrides a rule slot | The override wins |
| Two or more override one slot | `RULE_CONFLICT {slot, contenders}` unless `conflicts.rules` names a contender, or the defining plugin to keep its own |
| Several hooks on one point | Hooks listed in `conflicts.order[point]` run first, in list order; the rest follow in plugins order, then manifest order |
| Missing `requires`, `engineApi` mismatch, duplicate card id, bad or unknown manifest field | `PLUGIN_LOAD {reason, …}`, naming the plugin at fault, or for a duplicate zone, store entry or card the id (`duplicate_card {card}`) |
| `conflicts` naming something it cannot use | `INVALID_CONFIG {layer, path, reason, …}`, reason `unknown_plugin`, `unknown_slot`, `not_a_contender`, `unknown_point`, `unknown_hook` or `wrong_point` |

A config layer (a preset file, or the match's own overrides) holds `config` (A7) and `conflicts`:

```json
{
  "config": { "core": { "victory": { "deckExhaustion": "most_achievements" } } },
  "conflicts": {
    "rules": { "draw.selectDeck": "expansion_a" },
    "order": { "playTriggers": ["expansion_b.onIcon", "expansion_c.onTrigger", "expansion_a.onPlay"] }
  }
}
```

Hook ordering lives in a preset file, so the kernel never names any specific expansion. **A preset is shared by matches with different plugin sets**: in the preset layer, a `config` section, a `rules` winner or an `order` hook id (by its `<plugin>.` prefix) naming a plugin the match does not load is skipped; entries for loaded plugins stay strict (`unknown_hook`, `wrong_point`, `unknown_slot`, `not_a_contender`, and `unknown_point` for a list that keeps any entry). The match layer is strict throughout. The match layer replaces the preset per slot and per point.

The resolved result — plugin ids, versions, manifests, handler names, optional `codeHash` per bundle, cards, config schemas, merged config, slot winners, hook/interceptor/modifier order — is frozen into the ruleset and hashed as `ruleset.hash`. Refusing a replay under another hash is the server's job (phase 3).

## A5. Execution model: one action = one transaction

**Definition.** A *resolution* is one confirmed action plus every decision any player makes while it resolves.

```
resolve(committedState, action, answers[]) →
    done   { newState, events }      → commit everything in one DB transaction
  | needs  { choice, previewEvents } → commit nothing; wait for that player's answer
  | fault  { error }                 → commit nothing; the whole chain is void
```

| Property | How |
|---|---|
| **All or nothing** | Committed state stays at "before the action" until the chain finishes. A crash, bug or exhausted budget at any depth leaves it there |
| **No interleaving** | While a resolution is open, the only accepted command is the pending player's answer |
| **Durable** | The action and each answer are logged as they arrive. After a restart the server replays them to the same pending decision |
| **No undo** | There is no cancel command, for actions or answers. Acceptance is final |
| **Choice anywhere** | `ctx.choose()` suspends by unwinding; when the answer arrives the chain re-runs from the action start with `answers[]` and reaches the same point. Works inside interceptors and nested hooks too |

While a resolution is open, other players see its events flagged `provisional`; a closing `resolution_committed` or `resolution_voided` event settles them. Each `submit()` and `answer()` outcome exposes `newEvents` (the delta since the previous pending checkpoint, `previewEvents.slice(prevCount)`) alongside the cumulative preview stored on `OpenResolution`, so the server fans out only new provisional events per step. On each re-run the kernel asserts the event prefix, choice specs, and per-choice event counts (`eventsAtChoice`) are identical; any difference raises `NONDETERMINISM` naming the plugin. `submit()` distinguishes client/rule rejections (`status: "rejected"`, no notice) from plugin/kernel execution faults (`status: "voided"` with a `resolution_voided` notice, recorded as an incident).

**Two honest limits.**
1. A chain that needs a mid-chain decision cannot be instantaneous. "All or nothing" holds for *state*; information a player already saw in a preview (a drawn card) cannot be unseen if the chain is later voided. Voiding happens only on faults, never in normal play, and is recorded as an incident with a replay bundle.
2. Re-running from the action start costs O(decisions²). Negligible in native mode; a significant cost multiplier if combined with fresh sandbox VMs (see §A6).

**Client confirm & restart rehydration.** Confirmation is client UI: `validateAction(ruleset, match, action)` returns read-only `{ ok: true } | { ok: false, error }` without mutating state or leaking draws. After a server restart, `reopen(ruleset, committed, action, answers)` rehydrates `OpenResolution` from stored `(action, answers)`. Because `reopen()` runs without `expect` and returns all preview events in `newEvents`, `open_resolutions` persists `previewHash` (canonical hash of preview events, choices, and `eventsAtChoice`) and `previewCount`: on restart the server verifies the rehydrated preview matches `previewHash` (failing closed with `NONDETERMINISM` + void/incident on drift) and suppresses re-persisting or re-broadcasting already-persisted provisional events.

## A6. Fan-made sandbox — what it changes

| Aspect | Trusted only | With sandbox |
|---|---|---|
| Plugin ↔ kernel boundary | Could share objects | **Data only**: JSON in, JSON out, handlers addressed by name; `cloneData` / `canonicalJson` cap depth and total visited nodes against shared-reference DAG OOMs |
| Ambient authority | Full process access | None: no files, network, clock, randomness. Only `ctx` |
| Plugin memory | Could keep module state | Isolated VM per resolution (snapshot/clone or fresh instance — startup cost must be benchmarked in Phase 5); persistent data only via `ctx.store`, inside hashed game state |
| Runaway code | Hangs the server | Deterministic budgets → fault → chain void (A5 makes this safe) |
| Text from plugins | Free | None: prompts, rejections, errors, `setStore`/`setAttr` values, manifest initial values, `bundle.cards`, `pileRef.key`, and `legal`/`legalFilter` outputs enforce recursive `KEY_PATTERN` (`^[A-Za-z0-9_.:-]{1,64}$`) on both object keys and leaf strings; `patternProperties` enforces an escape- and char-class-aware linear-time regex subset. Provides EN/FR localisation and UI/ReDoS safety — **not** information-flow confidentiality against a malicious plugin, because `Ctx` gives handlers full read access to hidden piles/stores and 64-char keys, option orderings, and store mutations remain covert channels |
| Power per plugin | All-or-nothing trust | `setStore`/`setAttr` require zone/store ownership in all modes. Host-supplied `LoadOptions.policy` (`trust: "trusted" \| "sandboxed"`, target-scoped `grants`, no `"*"` wildcards, folded into `ruleset.hash`): a `sandboxed` plugin is default-deny at load time for slot overrides (`overrideSlots`), active cross-plugin op/action interceptors (`interceptOps`, `interceptActions`), cross-plugin query modifiers (`modifyQueries`), `"legalFilter"` hooks (`legalFilter`), and unscoped or cross-plugin `"visibility"` hooks (`visibilityZones`; own-zone scoped `"visibility"` needs no grant); and at runtime for cross-plugin `spawn`/`move` (both `from.zone` and `to.zone`)/`shuffle`/`reveal` (`mutateZones`) and `ctx.finish()` (`finish`). `SourcePluginBundle` (`source: string`, mutually exclusive with `handlers`) fails closed if marked `"trusted"` or when no sandbox runtime is attached |
| Cost | — | One extra runtime, harder debugging, one more test mode |

**Confused-deputy boundary.** Kernel grants enforce direct kernel-primitive and manifest-extension isolation only—not op-level ACLs inside trusted plugins. Because trusted plugins such as `base` expose public named ops (`endGame`, `eliminate`, `transfer`, etc.) via `ctx.op()` and lifecycle handlers via `ctx.invoke("base", ...)`, a zero-grant `sandboxed` plugin calling a public `base` op executes inside trusted `base` (and checking the full `run.pluginStack` inside `OpCtx.finish()` would falsely break normal cards triggering deck-exhaustion via `ctx.op("draw", ...)`). Restricting trusted-plugin op entrypoints from untrusted callers is a plugin-level policy concern if ever needed, not a kernel grant invariant.

**Server trust/grant persistence & authoritative source `codeHash`.** `LoadOptions.policy` is strictly host-owned: `trust` and `grants` never come from `manifest` (plugin-authored) or HTTP `POST /matches` `config` (client-authored). When `packages/server` enables sandboxed plugins, `PluginRegistry` must supply per-plugin `trust` and allowed `grants` from server configuration, and `MatchRow` / `ReplayBundle` must persist the resolved policy (or derive it deterministically from server policy) so `ruleset.hash` verifies identically across restart and replay. Once a sandbox runtime attaches to `SourcePluginBundle`, `loadRuleset()` must derive `codeHash = hashData(bundle.source)` authoritatively from the JS source string rather than trusting a caller-supplied hash.

**Budgets must be counted, not timed.** A wall-clock timeout would let one replay void a chain that another completes. Kernel-counted in both modes: `ops`, `calls` (total handler invocations), `decisions`, `depth`, and `cloneData` node cap. Sandbox-only: instruction fuel, memory.

**What a sandbox does not give you: fair rules or covert-channel confidentiality.** A plugin *is* rules: a malicious fan card can still favour one seat or encode hidden state through legal choices/mutations. The sandbox protects the host process and other matches, not game fairness or information-flow secrecy from an untrusted rule script.

**Decision in this plan.** Every row of the "with sandbox" column except the guest VM runtime itself is shipped and enforced in Phases 0–5a. The Phase 5a QuickJS spike (`docs/reports/phase5-quickjs-spike.md`) returned **NO-GO** on `quickjs-emscripten@0.32.0` under Bun `1.3.14` (`malloc_usable_size unavailable` breaks `setMemoryLimit` with 1.18 GB permanent WASM bloat; no bytecode caching pushes 705-card `legal`/`visibility` p95 to ~20 ms and 10-decision chains to ~195 ms). Per §A12, Phase 5b is **parked** (no `quickjs-emscripten` runtime shipped); reopen only on a runtime with accurate allocator accounting + bytecode caching (custom QuickJS-NG WASM/FFI) or a Rust + Wasmtime host.

## A7. Configuration (requirement 7)

Layered JSON: plugin `config.json` defaults ← preset `config` ← match `config`, each keyed by plugin id (`{"config": {"base": {…}}}`). Objects merge key by key; arrays and scalars replace. Each plugin's `config.schema.json` checks its defaults at load, then the merged value after each layer, so an error names its layer even when a later layer would overwrite the bad value: `INVALID_CONFIG {layer, plugin, path, reason}`, with `reason` one of `type`, `enum`, `minimum`, `maximum`, `required`, `unknown_key`, `invalid_key`, `duplicate_item`, `unknown_plugin`, `no_schema`. The schema is a small JSON-Schema subset run by the kernel (`type`, `enum`, `minimum`, `maximum`, `required`, `properties`, `additionalProperties`, `patternProperties`, `items`, `uniqueItems`, plus annotations); any other keyword fails the load (`PLUGIN_LOAD invalid_config_schema`), never ignored. The merged config is frozen into the ruleset, read through `ctx.config()`, and part of its hash. Cross-field rules such as `players.min <= players.max` are the plugin's setup check, at match start.

Example plugin `config.json`:

```json
{
  "players": { "min": 2, "max": 5 },
  "ages": { "max": 11 },
  "setup": { "startingHandSize": 2, "firstPlayerRule": "alphabetical" },
  "turn": { "actionsPerTurn": 2, "firstTurnActionRule": "official" },
  "achievements": {
    "standardMaxAge": 10,
    "costMultiplier": 5,
    "targetByPlayerCount": { "2": 6, "3": 5, "4": 4, "5": 3 },
    "specialEnabled": true,
    "special": ["milestone_a", "milestone_b"]
  },
  "dogma": { "shareBonusDraw": true, "selfExecuteMaxDepth": 16 },
  "victory": { "byAchievements": true, "deckExhaustion": "highest_score", "cardEffectWins": true }
}
```

Unrecognized keys are rejected by the schema (`unknown_key`) rather than silently ignored. Plugin card definitions are exported as text-free structural JSON at build time; the running server never reads raw card text.

## A8. Determinism, seed, log

| Practice | Design |
|---|---|
| Seed & PRNG | Server-generated secret seed (secret until the game ends) feeding a 256-bit ChaCha20 CSPRNG (SHA-256 key derivation, JSON-serializable `{ key: number[8], counter }`, unbiased rejection-sampled `nextInt`) so observed cards cannot reveal hidden decks or opponent hands. `KernelState.rng.key` is secret and must never be exposed in any snapshot or debug endpoint before match end |
| Authoritative record | Committed command log `{seq, commandId, seat, action, answers[], stateHashAfter}` (State = fold(seed, ruleset, committed log)), plus a separate `open_resolutions` row `{resolutionId, baseVersion, action, answers[], previewHash, previewCount}` while a chain is suspended. Voided resolutions clear `open_resolutions`, write an incident record, and stay in `command_results` for idempotency without entering committed state replay |
| Derived records | Event journal with per-field visibility; snapshots at committed boundaries. Both rebuildable |
| Kernel purity | No clock, no `Math.random`, no unordered iteration. Timestamps live only in the server envelope |
| Drift detection | Replay stops at the first `rulesetHash` or `stateHashAfter` mismatch; restart `reopen()` verifies `previewHash` |
| Client-facing version | Clients get `version` (command seq) and `streamSeq`, never a hash of hidden state |

## A9. Server

**Identity (req. 2).** `POST /matches` creates the match and seat join codes. `POST /matches/:id/join` returns an opaque seat token, stored hashed. The seat always comes from `Authorization: Bearer`, never from URL or body. `GET /matches/:id` captures and returns `{ version, streamSeq, view, legalActions, resolution }` atomically inside the per-match lock.

**Commands (req. 1, 3).** `POST /matches/:id/commands` accepts either a new action (`{commandId, expectedVersion, action}`, valid only when no resolution is open) or an answer (`{commandId, resolutionId, choiceIndex, selected}`, since `state.version` advances only on commit). `expectedVersion` is strictly required on action commands so normal turn play never acts on a stale board; during simultaneous phases such as `initial_meld` (where multiple seats commit at `version = 0`), clients auto-retry with a fresh `commandId` and the updated `version` returned on `409 STALE_VERSION`.

| Case | Response |
|---|---|
| New `commandId`, version/cursor matches | Resolve, persist, `200 {version, streamSeq, view, legalActions, resolution: {resolutionId, choiceIndex} \| null}` |
| Same `commandId`, same payload | Stored response again, `replayed: true` |
| Same `commandId`, different payload | `409 COMMAND_ID_REUSED` |
| Stale `expectedVersion` or `(resolutionId, choiceIndex)` | `409 STALE_VERSION {version, streamSeq}` |
| Rule violation (`rejected`) or voided fault (`voided`) | Stored in `command_results`, so a retry gets the same error; `voided` faults also write an incident bundle |

One writer per match. Answers are keyed `(resolutionId, choiceIndex)`, so a duplicate or out-of-order answer cannot apply twice.

**Subscribe (req. 4).** `GET /matches/:id/stream` — SSE, authenticated, one redacted stream per seat (`redactEvent` drops `null` entries and strips raw `event.seq` before fan-out), `id: <streamSeq>` on every event. `streamSeq` is a server-side monotonic sequence persisted in `events`, decoupled from `KernelState.eventSeq`—so when a provisional chain voids and committed `KernelState.eventSeq` stays unchanged, SSE IDs are never reused and `Last-Event-ID` reconnects never collide or lose events.
- Connecting without `Last-Event-ID` emits an initial `snapshot` frame (`id: <streamSeq>`) carrying `{ version, streamSeq, view, legalActions, resolution }` captured atomically, then streams strictly `streamSeq > snapshot.streamSeq` so clients never miss or double-apply provisional events.
- Reconnecting with `Last-Event-ID` replays the gap `streamSeq > lastEventId`; if the gap spans a voided chain or `Last-Event-ID` is stale/unknown, or whenever a live chain voids (`resolution_voided`), the server emits a `resync` frame carrying the fresh committed snapshot so clients never have to roll back provisional state locally.
- SSE rather than WebSocket: the upstream direction is already idempotent HTTP and SSE has resume built in.

**Push later.** A `Notifier` port consumes the same per-seat fan-out; fires on `your_turn`, `choice_requested`, `game_finished` when the seat has no live stream; carries no hidden information.

**Secrecy.** Redaction happens in the kernel projector and at fan-out, never client-side. Replay is served only for finished matches. Whether hand/score card backs (age, set) are public is **[unverified]** → a per-zone `backInfo` config flag.

**Ports:** `MatchStore`, `EventBus`, `Notifier`, `Clock`, `IdGenerator`. **Tables:** `matches`, `seats`, `commands`, `open_resolutions`, `command_results`, `events`, `snapshots`, `push_subscriptions`.

## A10. Phases — each ends green

| Phase | Outcome | Proof |
|---|---|---|
| 0 Skeleton | New kernel with the A5 atomic-chain model and deterministic replay | Per-seat views and atomicity tests green |
| 1 Core & config | JSON config layering, conflict detection, and kernel purity guard | Kernel contains no card or expansion identifier (`purity.test.ts`) |
| 2 Interception | Additive/gated `legal`, `validateAction`, `reopen`, op/action interceptors, queries/modifiers, slot/hook/`cardOwner` dispatch, `setStore`/`setAttr` ownership, leak-safe `redactEvent` + zone-scoped `"visibility"` hook + `backInfo`, `Outcome.newEvents`, `codeHash` | Interception, visibility, and contract suites green |
| 3 Server | Seats/auth, SQLite store (`commands` + `open_resolutions` with `previewHash`/`previewCount`), atomic `(view, streamSeq)` commands + simultaneous-phase retry, SSE (`snapshot` + `streamSeq` + void `resync`), replay gating, OpenAPI, dynamic `PluginPack` loader | A11 tests |
| 4 Hardening | Leak property test, fuzz to termination, plugin-author guide | A11 tests |
| 5a Sandbox prep + spike | QuickJS Go/No-Go spike (`docs/reports/phase5-quickjs-spike.md` → **NO-GO** on `quickjs-emscripten@0.32.0`); close recursive `store`/`attr`/initial/`cards`/pile-key/`legal`+`legalFilter` free-text channels & linear-time `patternProperties` guard; host-supplied trust tiers + target-scoped default-deny grants folded into `ruleset.hash` + fail-closed `SourcePluginBundle` stub | Reproducible spike report; all channel & grant regression tests green; §A12 pivot logged |
| 5b Sandbox runtime (parked) | Guest VM runtime for `SourcePluginBundle` + server `PluginRegistry`/`MatchRow`/`ReplayBundle` policy persistence + authoritative source `codeHash` — requires custom QuickJS-NG allocator+bytecode build or Rust/Wasmtime host | Contract kit green in both modes; an infinite-loop or OOM plugin voids its chain identically on replay without host bloat |

## A11. Verification

- `bun test`, `bun run typecheck`, direct rule/contract/spike suites, and deterministic seeded replay checks on every change.
- **Atomicity:** inject a fault at each depth of a multi-decision chain → committed state equals pre-action state; `resolution_voided` emitted.
- **Idempotency:** same `commandId` twice → one log row, identical bodies. Kill the server mid-resolution, restart → same pending decision, same hash.
- **Stream:** reconnect with `Last-Event-ID` → no gap, no duplicate.
- **Leak:** over many seeded games, no card id from another seat's private zone appears in a seat's views or stream before a visible event reveals it.
- **Auth:** seat A's token on seat B's routes → 403.
- **Conflict:** two fake plugins override one slot → `RULE_CONFLICT`; with config → resolved; `rulesetHash` changes.
- **Determinism:** a fake plugin with hidden module state trips `NONDETERMINISM`.

## A12. Strongest objections

1. **Speculative generality.** Every extension point ships with automated contract tests and real plugin consumers; the plugin API stays `0.x` while evolving.
2. **QuickJS-emscripten sandbox blockers (verified in Phase 5a).** The spike (`docs/reports/phase5-quickjs-spike.md`) proved fuel determinism and cross-VM unwinding work under Bun `1.3.14`, but `quickjs-emscripten@0.32.0` fails both `setMemoryLimit` (`malloc_usable_size unavailable` → 1.18 GB permanent WASM bloat) and 705-card fresh-VM latency (no bytecode caching → ~20 ms p95 `legal`/`visibility`). Fallback per decision: stay on kernel-counted `ops`/`calls`/`decisions`/`depth` budgets for trusted plugins until a custom QuickJS-NG binding (allocator accounting + bytecode cache) or Rust/Wasmtime host is justified.
3. **Re-execution needs disciplined plugins.** The prefix assertion detects hidden state; only a guest VM sandbox prevents it.

## Sources [web]

- quickjs-emscripten (Bun support, memory limit, interrupt handler): https://github.com/justjake/quickjs-emscripten
- Figma's move to QuickJS-in-WebAssembly (2019): https://www.figma.com/blog/how-we-built-the-figma-plugin-system/ and https://madebyevan.com/figma/an-update-on-plugin-security/
- Wasmtime deterministic execution and fuel: https://docs.wasmtime.dev/examples-deterministic-wasm-execution.html
