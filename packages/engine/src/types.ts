import type { Json } from "./data.js";

export type Seat = string;
export type CardId = string;

/** Who may see something: everyone, only the owning seat, or nobody. */
export type Visibility = "all" | "owner" | "none";

// ---------------------------------------------------------------------------
// Manifest (data only — §A3)
// ---------------------------------------------------------------------------

export interface ZoneDecl {
  id: string;
  /** "seat": one pile (family) per seat; "shared": one pile (family) for the table. */
  owner: "seat" | "shared";
  /** A keyed zone is a family of piles addressed by a string key (a colour, an age). */
  keyed: boolean;
  /** Who sees the card ids in a pile of this zone. */
  cards: Visibility;
  /** Who sees how many cards a pile holds. */
  count: Visibility;
  /** Who sees card-back metadata (`backFields`) when card faces are hidden. Defaults to `"none"`. */
  backInfo?: Visibility;
  /** Card registry fields exposed on card backs when `backInfo` grants visibility (e.g. `["age", "set"]`). */
  backFields?: string[];
  /** Per-pile attributes (for example a splay direction) with their visibility. */
  attrs?: Record<string, { initial: Json; visibility: Visibility }>;
}

export interface StoreDecl {
  id: string;
  /** "shared": one value; "seat": one value per seat. */
  scope: "shared" | "seat";
  visibility: Visibility;
  initial: Json;
}

export interface NamedHandlerDecl {
  id: string;
  handler: string;
}

/** A player action declaration, with an optional read-only validator for client-confirm (§A5). */
export interface ActionDecl extends NamedHandlerDecl {
  validate?: string;
}

/**
 * An exclusive rule slot this plugin defines (§A3). Exactly one plugin defines
 * a slot. `handler` is optional while the defining plugin implements the slot
 * inline; the kernel records the resolution but does not dispatch slots yet.
 */
export interface SlotDecl {
  id: string;
  handler?: string;
}

/** Replaces another plugin's implementation of a rule slot. */
export interface OverrideDecl {
  slot: string;
  handler: string;
}

/**
 * A handler on an additive point (a lifecycle hook such as a meld trigger).
 * Its id is `<plugin id>.<name>`, so an order list in config names its plugin.
 */
export interface HookDecl {
  id: string;
  point: string;
  handler: string;
  /** Optional zone filter for `point: "visibility"` hooks; skips evaluation on unlisted zones. */
  zones?: string[];
}

export type InterceptorStage = "instead" | "before" | "after";

/**
 * Intercepts a named op at one stage (`instead`, `before`, `after`).
 * Its id is `<plugin id>.<name>`. With `optional: true`, missing target ops
 * from unloaded plugins are skipped silently at load time.
 */
export interface InterceptorDecl {
  id: string;
  op: string;
  stage: InterceptorStage;
  handler: string;
  optional?: boolean;
}

/**
 * Intercepts a named player action at one stage (`instead`, `before`, `after`).
 * Its id is `<plugin id>.<name>`.
 */
export interface ActionInterceptorDecl {
  id: string;
  action: string;
  stage: InterceptorStage;
  handler: string;
  /** Optional read-only validator for `stage: "instead"` used by `validateAction()`. */
  validate?: string;
  optional?: boolean;
}

/** A named read-only derived-value query defined by a plugin. */
export interface QueryDecl {
  id: string;
  handler: string;
}

/**
 * A read-only modifier piped after a query's defining handler.
 * Its id is `<plugin id>.<name>`. With `optional: true`, missing target queries
 * from unloaded plugins are skipped silently at load time.
 */
export interface ModifierDecl {
  id: string;
  query: string;
  handler: string;
  optional?: boolean;
}

/** Valid return shapes for an `instead` op or action interceptor. */
export type InsteadDecision =
  | { action: "pass" }
  | { action: "modify"; args: Json }
  | { action: "replace"; result?: Json }
  | { action: "cancel"; result?: Json };

export interface Manifest {
  id: string;
  version: string;
  /** Semver-style range on the kernel API, e.g. "^0.1". */
  engineApi: string;
  requires?: string[];
  zones?: ZoneDecl[];
  store?: StoreDecl[];
  /** Named state mutations. Every change to match state goes through one. */
  ops?: NamedHandlerDecl[];
  /** Player actions, addressed by `action.type`. */
  actions?: ActionDecl[];
  /** Handler run once when a match is created. */
  setup?: string;
  /** Additive handler contributing candidate legal actions for a seat (read-only). */
  legal?: string;
  /** Rule slots this plugin defines. */
  slots?: SlotDecl[];
  /** Rule slots of other plugins this plugin replaces. Two overrides of one slot need a config winner. */
  overrides?: OverrideDecl[];
  /** Handlers on additive points. Order: config `conflicts.order`, else the plugins array. */
  hooks?: HookDecl[];
  /** Op interceptors (`instead`, `before`, `after`). */
  interceptors?: InterceptorDecl[];
  /** Action interceptors (`instead`, `before`, `after`). */
  actionInterceptors?: ActionInterceptorDecl[];
  /** Read-only derived-value queries this plugin defines. */
  queries?: QueryDecl[];
  /** Read-only modifiers for declared queries. */
  modifiers?: ModifierDecl[];
}

/** Registry data for one card. The kernel reads only `id`; the rest is opaque plugin data. */
export interface CardRecord {
  id: CardId;
  [field: string]: Json;
}

/**
 * Handler functions are addressed by name from the manifest. The kernel calls
 * them with a capability object and a JSON input, and accepts only JSON back.
 */
// The `never` parameters make every concrete handler signature assignable here;
// the kernel supplies the right capability object for each handler kind.
export type HandlerFn = (ctx: never, input: never) => unknown;

export type PluginTrust = "trusted" | "sandboxed";

/**
 * Target-scoped, default-deny grants for `sandboxed` plugins (§A6).
 * Explicit ID lists only — no `"*"` wildcards.
 */
export interface PluginGrants {
  /** Rule slot ids this sandboxed plugin may override. */
  overrideSlots?: readonly string[];
  /** Cross-plugin op ids this sandboxed plugin may intercept. */
  interceptOps?: readonly string[];
  /** Cross-plugin action ids this sandboxed plugin may intercept. */
  interceptActions?: readonly string[];
  /** Cross-plugin query ids this sandboxed plugin may modify. */
  modifyQueries?: readonly string[];
  /** Cross-plugin zone ids this sandboxed plugin may inspect via `"visibility"` hooks. */
  visibilityZones?: readonly string[];
  /** Cross-plugin zone ids this sandboxed plugin may mutate via `spawn`/`move`/`shuffle`/`reveal`. */
  mutateZones?: readonly string[];
  /** Whether this sandboxed plugin may register a `"legalFilter"` hook. */
  legalFilter?: boolean;
  /** Whether this sandboxed plugin may call `OpCtx.finish()`. */
  finish?: boolean;
}

/** Canonical, sorted, deep-frozen grants stored on a `LoadedPlugin` and folded into `ruleset.hash`. */
export interface NormalizedPluginGrants {
  readonly overrideSlots: readonly string[];
  readonly interceptOps: readonly string[];
  readonly interceptActions: readonly string[];
  readonly modifyQueries: readonly string[];
  readonly visibilityZones: readonly string[];
  readonly mutateZones: readonly string[];
  readonly legalFilter: boolean;
  readonly finish: boolean;
}

/** Host-supplied trust tier and grants for one plugin (never plugin- or client-authored). */
export interface PluginPolicy {
  trust?: PluginTrust;
  grants?: PluginGrants;
}

/** Host-only options passed to `loadRuleset()`. */
export interface LoadOptions {
  /** Per-plugin trust tiers and target-scoped grants, keyed by plugin id. */
  policy?: Readonly<Record<string, PluginPolicy>>;
}

export interface BasePluginBundle {
  manifest: Manifest;
  cards?: CardRecord[];
  /** Default config: the bottom layer, under the preset and the match overrides. */
  config?: Json;
  /** JSON-Schema subset every config layer of this plugin is checked against. Required when `config` is set. */
  configSchema?: Json;
  /** Optional content hash of the bundle's handler code, folded into `ruleset.hash`. */
  codeHash?: string;
}

export interface NativePluginBundle extends BasePluginBundle {
  handlers: Record<string, HandlerFn>;
  source?: undefined;
}

export interface SourcePluginBundle extends BasePluginBundle {
  /** Self-contained JS source string for sandboxed execution (mutually exclusive with `handlers`). */
  source: string;
  handlers?: undefined;
}

export type PluginBundle = NativePluginBundle | SourcePluginBundle;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export interface PileRef {
  zone: string;
  seat?: Seat;
  key?: string;
}

export interface Pile {
  ref: PileRef;
  /** Bottom to top: the last element is the top card. */
  cards: CardId[];
  attrs: Record<string, Json>;
}

export interface MatchStatus {
  finished: boolean;
  winners: Seat[];
  reason: string | null;
}

/** Serialisable 256-bit ChaCha20 CSPRNG state (8 little-endian uint32 key words + word counter). */
export interface RngState {
  key: number[];
  counter: number;
}

/** Committed match state. Plain JSON, so it can be cloned, hashed and stored. */
export interface KernelState {
  matchId: string;
  seats: Seat[];
  rng: RngState;
  /** Number of committed resolutions. */
  version: number;
  eventSeq: number;
  piles: Record<string, Pile>;
  /** Shared values by id; per-seat values as `{ [seat]: value }`. */
  store: Record<string, Json>;
  status: MatchStatus;
}

// ---------------------------------------------------------------------------
// Events (emitted by kernel primitives only — §A6)
// ---------------------------------------------------------------------------

export type Audience = "all" | Seat[];

export type KEvent =
  /** `args` lets a re-run detect diverging op arguments; redaction omits `op` events for every viewer. */
  | { seq: number; type: "op"; op: string; caller: string; depth: number; args: Json }
  | {
      seq: number;
      type: "move";
      card: CardId;
      from: PileRef | null;
      to: PileRef;
      at: "top" | "bottom";
      /** Viewers who may see `card` identity. */
      visibleTo: Audience;
      /** Viewers who see `cards` or `count` on `from`; others receive `from: null`. */
      fromKnownTo: Audience;
      /** Viewers who see `cards` or `count` on `to`; others receive `to: null`. */
      toKnownTo: Audience;
      /** Optional per-endpoint card-back metadata when `card` is hidden and `backInfo` applies. */
      fromBack?: Record<string, Json>;
      fromBackVisibleTo?: Audience;
      toBack?: Record<string, Json>;
      toBackVisibleTo?: Audience;
    }
  | { seq: number; type: "attr"; pile: PileRef; name: string; value: Json; visibleTo: Audience }
  | { seq: number; type: "store"; id: string; seat?: Seat; value: Json; visibleTo: Audience }
  | { seq: number; type: "reveal"; card: CardId; pile: PileRef; visibleTo: Audience }
  | { seq: number; type: "shuffle"; pile: PileRef; visibleTo: Audience }
  | { seq: number; type: "finish"; winners: Seat[]; reason: string };

export type KEventBody = KEvent extends infer E
  ? E extends { seq: number }
    ? Omit<E, "seq">
    : never
  : never;

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

export interface ChoiceOption {
  id: string;
  enabled?: boolean;
}

/** What plugin code passes to `ctx.choose`. Prompts are keys plus typed params. */
export interface ChoiceSpec {
  seat: Seat;
  prompt: string;
  params?: Record<string, Json>;
  options: ChoiceOption[];
  min: number;
  max: number;
  ordered?: boolean;
}

/** A validated, normalised choice as stored and shown to the chooser. */
export interface PendingChoice {
  index: number;
  seat: Seat;
  prompt: string;
  params: Record<string, Json>;
  options: Array<{ id: string; enabled: boolean }>;
  min: number;
  max: number;
  ordered: boolean;
}

export type Answer = string[];

/** A player action. `seat` comes from the server's authentication, never from the client body. */
export interface Action {
  type: string;
  seat: Seat;
  [field: string]: Json;
}

export interface Budgets {
  /** Named ops per resolution run. */
  ops: number;
  /** Decisions per resolution. */
  decisions: number;
  /** Nesting depth of ops and handler invocations. */
  depth: number;
  /** Total handler invocations per run (ops, hooks, slots, queries, modifiers, legal). */
  calls: number;
}
