import type { CardId, Ctx, Json, PileRef, PluginBundle, Seat } from "@innovation/engine";

/** Splay directions of a board pile. */
export type Splay = "none" | "left" | "right" | "up" | "aslant";

/** Fixed Innovation colour order matching the catalog. */
export const COLORS: readonly string[] = ["red", "blue", "green", "yellow", "purple"];

/** Core icon ids in the catalog's canonical order. */
export const CORE_ICONS: readonly string[] = [
  "bulb",
  "castle",
  "clock",
  "crown",
  "factory",
  "food",
  "leaf",
  "person",
];

/** Icon slot identifiers in canonical printed order. */
export const ICON_SLOTS: readonly string[] = [
  "topLeft",
  "topCenter",
  "topRight",
  "bottomLeft",
  "bottomCenter",
  "bottomRight",
];

/** Canonical set ordering for deterministic `loadedSets()` iteration. */
export const CANONICAL_SET_ORDER = ["base", "echoes", "figures", "cities", "artifacts", "unseen"] as const;

/** Covered-card icon slots visible under each splay direction. */
export const SPLAY_VISIBLE: Readonly<Record<Splay, readonly string[]>> = {
  none: [],
  left: ["topRight", "bottomRight"],
  right: ["topLeft", "bottomLeft"],
  up: ["bottomLeft", "bottomCenter", "bottomRight"],
  aslant: ["topLeft", "bottomLeft", "bottomCenter", "bottomRight"],
};

/** Structural card metadata registered on a plugin bundle (no printed text). */
export interface CardData {
  id: string;
  set: string;
  age: number;
  value: number;
  color: string;
  featuredIcon: string | null;
  slots: Record<string, string | null>;
  slotSearchIcons?: Record<string, string>;
  bonusValue?: number;
  slotBonusOverrides?: Record<string, number>;
  effects: Array<{ ordinal: number; kind: string }>;
  order: number;
  alphaRank: number;
}

/** Turn state stored by `base` in store entry `"turn"`. */
export interface TurnState {
  phase: "setup" | "playing";
  /** Index into the seat order. */
  active: number;
  actionsRemaining: number;
  turnNumber: number;
  turnsStarted: number;
}

/** Sub-game lifecycle state stored by `base` in store entry `"subGameState"`. */
export interface SubGameState {
  epoch: number;
  depth: number;
  skipAdvance: boolean;
}

/** Read-only subset of `base` config returned by the `"base.config"` query. */
export interface BaseRulesConfig {
  players: { min: number; max: number };
  ages: { max: number };
  setup: { startingHandSize: number; firstPlayerRule: "alphabetical" | "random" | "host_first" };
  turn: { actionsPerTurn: number; firstTurnActionRule: "official" | "always_one" | "two_actions" };
  achievements: {
    standardMaxAge: number;
    costMultiplier: number;
    targetByPlayerCount: Record<string, number>;
    specialEnabled: boolean;
    special: string[];
  };
  dogma: { shareBonusDraw: boolean; selfExecuteMaxDepth: number };
  victory: {
    byAchievements: boolean;
    deckExhaustion: "highest_score" | "most_achievements";
    cardEffectWins: boolean;
  };
}

/**
 * Where a card is taken from: a base zone shorthand or any explicit `PileRef`
 * (for expansion zones such as `safe`, `forecast`, `display`, `museum`).
 */
export type Source = "hand" | "score" | "board_top" | "board_bottom" | "board_any" | PileRef;

/**
 * Where a card is sent: a base zone shorthand or any explicit `PileRef`.
 */
export type Dest = "hand" | "score" | "board_top" | "board_bottom" | PileRef;

/** A pile side in `exchange`: base `"hand"` / `"score"` shorthand or any explicit `PileRef`. */
export type ExchangeZone = "hand" | "score" | PileRef;

/** Composite draw purpose passed to `draw` so interceptors know why a card is drawn. */
export type DrawPurpose =
  | "draw"
  | "action"
  | "share"
  | "meld"
  | "score"
  | "tuck"
  | "reveal"
  | "achieve"
  | "safeguard"
  | "foreshadow";

export interface DrawOptions {
  /** Optional expansion/base set id to draw from. */
  set?: string;
  /** Semantic reason for the draw (for `draw.selectDeck` and interceptors). */
  purpose?: DrawPurpose;
  /** Optional destination pile overriding the default hand. */
  to?: PileRef;
  /** When true, do not shift `age` by `scope.valueDelta` (for dynamic/computed ages). */
  exactAge?: boolean;
}

/** Pile addresses of the zones the `base` manifest declares. */
export const Z = {
  deck: (age: number): PileRef => ({ zone: "deck", key: String(age) }),
  pool: (age: number): PileRef => ({ zone: "achievementPool", key: String(age) }),
  hand: (seat: Seat): PileRef => ({ zone: "hand", seat }),
  score: (seat: Seat): PileRef => ({ zone: "score", seat }),
  board: (seat: Seat, color: string): PileRef => ({ zone: "board", seat, key: color }),
  achievements: (seat: Seat, age: number): PileRef => ({ zone: "achievements", seat, key: String(age) }),
  /** The shared junk, one face-down pile per card age. */
  junk: (age: number): PileRef => ({ zone: "junk", key: String(age) }),
};

export function isPileRef(value: unknown): value is PileRef {
  return typeof value === "object" && value !== null && !Array.isArray(value) && typeof (value as PileRef).zone === "string";
}

/**
 * The dogma scope an effect runs in: the dogma action itself (depth 0), a
 * self-execution, or a super-execution (depth 1 and deeper). Demand flags and
 * card data live here, per scope; they are not game state.
 */
export interface ScopeState {
  demandTransferred: boolean;
  demandReturned: boolean;
  data: Record<string, Json>;
}

/** What the dogma action passes to one card effect run for one seat. */
export interface EffectInput {
  card: CardId;
  ordinal: number;
  /** The seat executing this effect. */
  actor: Seat;
  /** The seat that took the dogma action (or initiated the self/super-execution). */
  activator: Seat;
  demand: boolean;
  sharing: boolean;
  scope: ScopeState & {
    depth: number;
    selfExecute: boolean;
    forceOptional?: boolean;
    decisionSeat?: Seat;
    foreseen?: boolean;
    lastChildMutated?: boolean;
    valueDelta?: number;
  };
}

/** Work an effect asks the dogma action to do once the effect returns, in call order. */
export type DogmaRequest =
  | {
      type: "selfExecute";
      seat: Seat;
      card: CardId;
      nonDemandIndex?: number;
      forceOptional?: boolean;
      resumeAfter?: boolean;
      decisionSeat?: Seat;
    }
  | { type: "superExecute"; seat: Seat; card: CardId; resumeAfter?: boolean }
  | { type: "abort" };

export interface EffectOutput {
  scope: ScopeState;
  requests: DogmaRequest[];
}

export function cardOf(ctx: Ctx, id: CardId): CardData {
  return ctx.card(id) as unknown as CardData;
}

export function effectHandlerName(card: CardId, ordinal: number): string {
  return `card.${card}.${ordinal}`;
}

/** Printed effects of `card`; zero-effect cards return `[]`. */
export function effectsOf(card: CardData): Array<{ ordinal: number; kind: string }> {
  return card.effects;
}

/** True for dogma-executable effect kinds (excludes passive/triggered `karma` effects). */
export function isDogmaEffectKind(kind: string): boolean {
  return kind !== "karma";
}

/** True when `card` has at least one dogma-executable effect (non-karma). */
export function hasDogmaEffects(card: CardData): boolean {
  return effectsOf(card).some((e) => isDogmaEffectKind(e.kind));
}

/** Handler names required for every dogma-executable effect of `card` (excludes `karma`). */
export function dogmaEffectHandlerNames(card: Pick<CardData, "id" | "effects">): string[] {
  return card.effects.filter((e) => isDogmaEffectKind(e.kind)).map((e) => effectHandlerName(card.id, e.ordinal));
}

/**
 * Context-free canonical check: true when every dogma-executable effect of
 * `card` has an own handler entry in `handlers`. Use this in offline consumers
 * (such as catalog builders) instead of duplicating effect-kind filtering.
 */
export function isBundleCardImplemented(
  card: Pick<CardData, "id" | "effects">,
  handlers: Readonly<Record<string, unknown>>,
): boolean {
  return dogmaEffectHandlerNames(card).every((name) => Object.hasOwn(handlers, name) && typeof handlers[name] === "function");
}

/**
 * Returns every card record in `bundle` whose dogma effects are implemented in
 * `bundle.handlers`. Source-only bundles (without native `handlers`) return `[]`.
 */
export function implementedCardsOf(bundle: PluginBundle): CardData[] {
  if (!bundle.handlers || !bundle.cards) return [];
  const handlers = bundle.handlers;
  return (bundle.cards as unknown as CardData[]).filter((card) => isBundleCardImplemented(card, handlers));
}

export function isCardImplemented(ctx: Ctx, id: CardId): boolean {
  const owner = ctx.cardOwner(id);
  return dogmaEffectHandlerNames(cardOf(ctx, id)).every((name) => ctx.hasHandler(owner, name));
}
