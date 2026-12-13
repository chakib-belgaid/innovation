# Plugin Author Guide (`@innovation/engine` + `@innovation/card-sdk`)

This guide documents the live data-only plugin contract implemented by `@innovation/engine` (`KERNEL_API_VERSION = "0.1.0"`, `engineApi: "^0.1"`), `@innovation/card-sdk`, and `@innovation/server`. Every identifier in the kernel reference tables below is verified by automated tests against `packages/engine/src/`.

---

## 1. Plugin Bundle, Module, and Pack Contracts

### Single Plugin Module (`PluginModule`)

A plugin package exports a `createPlugin(): PluginBundle` factory (typed as `PluginModule`) from its built `package.json` `exports["."]` entrypoint (never raw `src/index.ts`):

```ts
import type { PluginBundle } from "@innovation/engine";

export function createPlugin(): PluginBundle {
  return {
    manifest,       // Static JSON declaration (strictly validated at load)
    handlers,       // Record<string, HandlerFn> addressed by manifest handler names
    cards,          // Optional CardRecord[] (globally unique ids, structure only)
    config,         // Optional default JSON config (requires configSchema)
    configSchema,   // Optional JSON-Schema subset validating defaults/preset/match layers
    codeHash,       // Optional deterministic hash of handler source, folded into ruleset.hash
  };
}
```

### Multi-Plugin Pack (`PluginPackModule`)

A repository or package bundling multiple plugins and conflict-resolution presets exports `createPluginPack(): PluginPack`:

```ts
import type { PluginPack } from "@innovation/engine";

export function createPluginPack(): PluginPack {
  return {
    plugins: [corePlugin(), expansionPlugin()],
    presets: { official: officialPresetLayer },
    defaultPlugins: ["core"],
  };
}
```

`@innovation/server` loads packs via `loadPluginPack(specifierOrDir)` (strictly resolving `package.json` `exports["."]`), populates a registry via `PluginRegistry.fromPack(pack)`, and supports `PLUGIN_PACK` / `PLUGIN_MODULES` in `packages/server/src/cli.ts`.

### Strict Load-Time Validation (`loadRuleset`)

- **Plugin IDs** match `/^[A-Za-z][\w:-]{0,63}$/` (`PLUGIN_ID_PATTERN`: must start with a letter; letters, digits, `_`, `:`, `-`; **dots are forbidden** so `<pluginId>.<name>` hook/interceptor/modifier IDs parse unambiguously). Manifest item IDs match `/^[A-Za-z][\w.:-]{0,63}$/` (`ID_PATTERN`).
- **Engine API range** uses semver caret syntax (`^major.minor` or `^major.minor.patch`), e.g. `engineApi: "^0.1"`, checked by `isApiCompatible()`.
- **Dependencies** (`requires: ["core"]`) must appear earlier in the `bundles` array passed to `loadRuleset`.
- **No unknown keys**: both top-level `manifest` fields and every sub-object inside `zones[*]`, `zones[*].attrs[*]`, `store[*]`, `ops[*]`, `actions[*]`, `queries[*]`, `slots[*]`, `overrides[*]`, `hooks[*]`, `interceptors[*]`, `actionInterceptors[*]`, and `modifiers[*]` are checked against explicit allow-lists. Typos fail immediately with `PLUGIN_LOAD { reason: "invalid_manifest", field, key }`.
- **No printed text in data**: cards carry structure only (`id`, `age`, `color`, `icons`, etc.); prompts and error rejections use key-shaped identifiers (`^[A-Za-z0-9_.:-]{1,64}$`) + typed params, never prose.
- **`codeHash`**: bind both your plugin sources and `@innovation/card-sdk`'s checked runtime digest (`CARD_SDK_CODE_HASH`) via `syncPluginCodeHash()` from `@innovation/card-sdk/tooling` so SDK or plugin handler edits always rotate `ruleset.hash`.

---

## 2. State Primitives: Zones, Visibility, Back Info, and Store

### Zones (`manifest.zones`)

Allowed keys: `id`, `owner` (`"seat" | "shared"`), `keyed` (`boolean`), `cards` (`Visibility`), `count` (`Visibility`), `backInfo?` (`Visibility`), `backFields?` (`string[]`), `attrs?` (`Record<string, { initial: Json; visibility: Visibility }>`).

- `Visibility` is `"all" | "owner" | "none"`.
- **Default-deny projection**: if a viewer can see neither `cards`, `count`, nor any `attrs` of a pile, the pile is omitted from `view.piles` entirely.
- **Card backs (`backInfo` + `backFields`)**:
  - In `project()`, `view.backs` is exposed only when `vis.cards === false`, `vis.count === true`, and `canSee(zone.backInfo, viewer, seat)` holds.
  - In `redactEvent()`, `fromBack` is gated on `seeFrom` and `toBack` is gated on `seeTo`, so moving into or out of an invisible zone never leaks its card-back fields.
  - Pairing `count: "none"` with `backInfo: "all"` is valid at load time because a dynamic `"visibility"` hook may turn `count` on during play.
- **Visibility timing on primitives**:
  - `OpCtx.spawn()` evaluates visibility hooks **post-mutation** (after placing the card).
  - `OpCtx.move()` evaluates `from` visibility **pre-mutation** and `to` visibility **post-mutation**.

### Store (`manifest.store`)

Allowed keys: `id`, `scope` (`"shared" | "seat"`), `visibility` (`Visibility`), `initial` (`Json`).

- **Strict ownership**: `OpCtx.setStore(id, value, seat?)` and `OpCtx.setAttr(pile, name, value)` are permitted **only by the plugin that declared the store entry or zone**. Cross-plugin direct writes fail with `OP_NOT_ALLOWED { reason: "not_owner" }`. Mutate another plugin's state by calling its named `ops` (`ctx.op(...)`).

---

## 3. Execution Model, Determinism, and Budgets

Every confirmed player action + all `ctx.choose()` answers inside it form one **atomic transaction**:

1. Write card/action logic as **straight-line synchronous code**. Call `ctx.choose(spec)` wherever a decision is needed.
2. When a decision has no recorded answer yet, the kernel suspends the run (`status: "pending"`), keeps `committed` untouched, and projects provisional views from the working state.
3. When the chooser submits an answer, the kernel **re-runs the action from the start**, feeding recorded answers back to each `ctx.choose()` and asserting exact prefix equality on emitted events, choices, and `eventsAtChoice`.
4. Any runtime exception, budget exhaustion, or prefix divergence **voids the entire chain** (`status: "voided"` + `resolution_voided` notice), leaving committed state byte-for-byte unchanged.

### Determinism Rules (Required to Avoid `NONDETERMINISM`)

- **Zero module-level mutable state**: never keep counters, caches, or `Set`/`Map` state across handler calls. Store persistent match data only in declared `store` entries via ops.
- **Zero ambient authority**: never call `Math.random()`, `Date.now()`, `performance.now()`, or read files/env inside handlers. Use `OpCtx.randomInt(maxExclusive)` and `OpCtx.shuffle(pile)` (backed by deterministic 256-bit ChaCha20 CSPRNG).
- **Pure read-only handlers**: `legal`, `validate`, `queries`, `modifiers`, `legalFilter`, and `visibility` run with `allowOps: false, allowChoices: false` and must not attempt mutations or choices.
- **Validate / submit symmetry**: an action's `validate` handler should reject with the same `ctx.reject(code, params)` conditions as its action handler; `"legalFilter"` runs before both `validateAction()` and `resolve()`.
- **Enumerated actions** require an exact match in the filtered list when the declaring plugin provides `legal` and the action lacks a validator. Declare a validator for parameterized actions and repeat the check in the action handler.

### Default Kernel Budgets (`DEFAULT_BUDGETS`)

| Budget | Default | What It Counts |
|---|---:|---|
| `ops` | `20_000` | Named op invocations per resolution |
| `decisions` | `512` | `ctx.choose()` prompts per resolution |
| `depth` | `64` | Nested handler/op/hook/query call stack depth |
| `calls` | `50_000` | Total handler invocations per resolution (stops flat query loops) |

`cloneData` and `canonicalJson` also enforce depth and total visited-node caps (`DATA_BOUNDARY`) against cycles and shared-reference DAGs.

---

## 4. The Six Extension Mechanisms & Conflict Resolution

Every orderable declaration (`hooks`, `interceptors`, `actionInterceptors`, `modifiers`) must use an ID prefixed with `<pluginId>.` (for example `myexp.onPlay`).

| Mechanism | Manifest Field | Allowed Item Keys | Purpose |
|---|---|---|---|
| **Actions** | `actions` | `id`, `handler`, `validate?` | Add a new player action type (`action.type`). `validate` runs read-only in `validateAction()`. |
| **Ops & Op Interceptors** | `ops`, `interceptors` | `id`, `handler` / `id`, `op`, `stage`, `handler`, `optional?` | Named state mutations. Stages: `"instead"` (`{ action: "pass" \| "modify" \| "replace" \| "cancel" }`), `"before"`, `"after"`. |
| **Action Interceptors** | `actionInterceptors` | `id`, `action`, `stage`, `handler`, `validate?`, `optional?` | Intercept a player action (`"instead"` supports `"pass" \| "modify" \| "replace"`, **not** `"cancel"`; `"validate"` allowed only on `"instead"`). |
| **Queries & Modifiers** | `queries`, `modifiers` | `id`, `handler` / `id`, `query`, `handler`, `optional?` | Read-only derived values piped through modifier chain `(ctx, { input, value }) => newValue`. |
| **Slots & Overrides** | `slots`, `overrides` | `id`, `handler?` / `slot`, `handler` | Exclusive rule replacement. One override wins automatically; 2+ overrides require `conflicts.rules[slot]`. |
| **Hooks** | `hooks` | `id`, `point`, `handler`, `zones?` | Additive (`ctx.hook`) or reducer (`ctx.reduceHook`) callbacks. `zones` is allowed only on `point: "visibility"`. |

- **Optional cross-expansion targeting**: set `optional: true` on `interceptors`, `actionInterceptors`, or `modifiers` targeting another expansion's op/action/query so your plugin loads cleanly even when that sibling expansion is absent.
- **Config layers** (`plugin defaults <- preset <- match`):
  - `conflicts.rules: { "<slot>": "<pluginId>" }` resolves exclusive slot conflicts (winner may be any contender or the definer).
  - `conflicts.order: { "<point>": ["<pluginId>.<id>", ...] }` sets execution order for hooks (`<point>`), op interceptors (`op:<op>:<stage>`), action interceptors (`action:<action>:<stage>`), or query modifiers (`query:<query>`).
  - Preset layers skip entries referencing absent plugins or skipped optional declarations; match layers are always strict.

---

## 5. Reference: Kernel Built-In Hooks

<!-- GUIDE-SECTION: kernel-hooks -->
| Point | Invoked By | Input | Return Value |
|---|---|---|---|
| `legalFilter` | `legalActions`, `validateAction`, `resolve` | `{ seat, actions }` | `{ actions: Action[] }` (returning a raw array throws `INVALID_ARGUMENT { reason: "legalFilter_output" }`) |
| `visibility` | `project`, `OpCtx.spawn`, `OpCtx.move`, `OpCtx.shuffle` | `{ zone, seat?, key?, viewer, defaultCards, defaultCount }` | `null` or `{ cards?: boolean, count?: boolean }` |

---

## 6. Shared Card SDK (`@innovation/card-sdk`)

- **Runtime export (`@innovation/card-sdk`)**: sandbox-pure (zero `node:*` imports). Exposes `CARD_SDK_VERSION`, `CARD_SDK_API_VERSION`, `CARD_SDK_CODE_HASH`, `isSdkApiCompatible()`, `COLORS`, `CORE_ICONS`, `ICON_SLOTS`, `SPLAY_VISIBLE`, `Z`, `effectHandler`, `makeCardCtx`, pure choice/selection helpers, and canonical implementation predicates (`isCardImplemented`, `isBundleCardImplemented`, `implementedCardsOf`, `dogmaEffectHandlerNames`).
- **Build-time tooling export (`@innovation/card-sdk/tooling`)**: exposes `collectTsSourceFiles`, `computeSdkCodeHash`, `computePluginCodeHash`, and `syncPluginCodeHash` so external plugin repos bind `CARD_SDK_CODE_HASH` + their own `src/**/*.ts` without reading sibling directories.

---

## 7. Minimal Standalone Plugin & Expansion Example

The example below defines a tiny two-plugin pack (`core` + `discount`) with a custom action, a query modifier, a hook, schema-validated config, and a deterministic `codeHash`:

```ts
import { hashData, type Action, type Ctx, type OpCtx, type PluginBundle, type PluginPack, type Seat } from "@innovation/engine";

interface DiscountConfig {
  discount: number;
}

export function createCorePlugin(): PluginBundle {
  return {
    manifest: {
      id: "core",
      version: "0.1.0",
      engineApi: "^0.1",
      store: [{ id: "points", scope: "seat", visibility: "all", initial: 0 }],
      ops: [{ id: "addPoints", handler: "opAddPoints" }],
      queries: [{ id: "core.claimCost", handler: "qClaimCost" }],
      actions: [{ id: "score", handler: "actScore", validate: "valScore" }],
      legal: "legalScore",
    },
    codeHash: hashData("core-example-v1"),
    handlers: {
      opAddPoints(ctx: OpCtx, args: { seat: Seat; amount: number }) {
        const prev = Number(ctx.store("points", args.seat) ?? 0);
        ctx.setStore("points", prev + args.amount, args.seat);
      },
      qClaimCost: () => 5,
      legalScore: (_ctx: Ctx, input: { seat: Seat }): Action[] => [{ type: "score", seat: input.seat }],
      valScore: () => null,
      actScore(ctx: Ctx, action: Action) {
        ctx.op("addPoints", { seat: action.seat, amount: 2 });
        ctx.hook("afterScore", { seat: action.seat });
      },
    },
  };
}

export function createDiscountPlugin(): PluginBundle {
  return {
    manifest: {
      id: "discount",
      version: "0.1.0",
      engineApi: "^0.1",
      requires: ["core"],
      store: [{ id: "scoresSeen", scope: "seat", visibility: "all", initial: 0 }],
      ops: [{ id: "bumpSeen", handler: "opBumpSeen" }],
      actions: [{ id: "bonus", handler: "actBonus", validate: "valBonus" }],
      legal: "legalBonus",
      hooks: [{ id: "discount.onScore", point: "afterScore", handler: "hOnScore" }],
      modifiers: [{ id: "discount.cost", query: "core.claimCost", handler: "modCost" }],
    },
    config: { discount: 1 },
    configSchema: {
      type: "object",
      additionalProperties: false,
      required: ["discount"],
      properties: { discount: { type: "integer", minimum: 0, maximum: 5 } },
    },
    codeHash: hashData("discount-example-v1"),
    handlers: {
      opBumpSeen(ctx: OpCtx, args: { seat: Seat }) {
        const prev = Number(ctx.store("scoresSeen", args.seat) ?? 0);
        ctx.setStore("scoresSeen", prev + 1, args.seat);
      },
      hOnScore(ctx: Ctx, input: { seat: Seat }) {
        ctx.op("bumpSeen", { seat: input.seat });
      },
      modCost(ctx: Ctx, input: { value: number }) {
        const cfg = ctx.config<DiscountConfig>();
        return Math.max(0, input.value - cfg.discount);
      },
      legalBonus(ctx: Ctx, input: { seat: Seat }): Action[] {
        return Number(ctx.store("scoresSeen", input.seat) ?? 0) >= 1 ? [{ type: "bonus", seat: input.seat }] : [];
      },
      valBonus(ctx: Ctx, action: Action) {
        if (Number(ctx.store("scoresSeen", action.seat) ?? 0) < 1) {
          ctx.reject("NO_SCORES_YET");
        }
      },
      actBonus(ctx: Ctx, action: Action) {
        if (Number(ctx.store("scoresSeen", action.seat) ?? 0) < 1) {
          ctx.reject("NO_SCORES_YET");
        }
        ctx.op("addPoints", { seat: action.seat, amount: 3 });
      },
    },
  };
}

export function createPluginPack(): PluginPack {
  return {
    plugins: [createCorePlugin(), createDiscountPlugin()],
    defaultPlugins: ["core"],
  };
}
```
