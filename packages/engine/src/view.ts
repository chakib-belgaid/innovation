import { cloneData, type Frozen, type Json } from "./data.js";
import type { Ruleset } from "./ruleset.js";
import { canSee, createVisibilityEvaluator, pickBackFields, type HostOptions } from "./run.js";
import type { Audience, CardId, KernelState, KEvent, MatchStatus, PileRef, Seat } from "./types.js";

export { canSee };

/** One pile as a given seat may see it. Fields the seat may not see are absent. */
export interface PileView {
  zone: string;
  seat?: Seat;
  key?: string;
  count?: number;
  cards?: CardId[];
  /** Card-back metadata per card (bottom to top) when faces are hidden and `zone.backInfo` grants visibility. */
  backs?: Array<Record<string, Json>>;
  attrs: Record<string, Json>;
}

export interface KernelView {
  matchId: string;
  version: number;
  viewer: Seat | null;
  seats: Seat[];
  status: MatchStatus;
  piles: PileView[];
  /** Visible store values: shared ids map to a value, per-seat ids to `{ seat: value }`. */
  store: Record<string, Json>;
}

function inAudience(audience: Audience, viewer: Seat | null): boolean {
  return audience === "all" || (viewer !== null && audience.includes(viewer));
}

/**
 * Per-seat projection. Visibility is declared by zones and store entries,
 * optionally refined by read-only `"visibility"` hooks; anything undeclared
 * is shown to nobody (default-deny). `viewer: null` is a spectator who sees
 * only what is public.
 */
export function project(
  ruleset: Ruleset,
  state: KernelState,
  viewer: Seat | null,
  options: HostOptions = {},
): KernelView {
  const piles: PileView[] = [];
  const visEval = createVisibilityEvaluator(ruleset, state, options);
  try {
    for (const key of Object.keys(state.piles).sort()) {
      const pile = state.piles[key]!;
      const zone = ruleset.zones.get(pile.ref.zone);
      if (!zone) continue;
      const vis = visEval.evaluate(pile.ref, viewer);
      const view: PileView = { zone: pile.ref.zone, attrs: {} };
      if (pile.ref.seat !== undefined) view.seat = pile.ref.seat;
      if (pile.ref.key !== undefined) view.key = pile.ref.key;
      if (vis.count) view.count = pile.cards.length;
      if (vis.cards) {
        view.cards = [...pile.cards];
      } else if (
        vis.count &&
        zone.backInfo &&
        zone.backInfo !== "none" &&
        zone.backFields &&
        zone.backFields.length > 0 &&
        canSee(zone.backInfo, viewer, pile.ref.seat)
      ) {
        view.backs = pile.cards.map((id) => pickBackFields(ruleset.cards.get(id), zone.backFields!));
      }
      for (const [name, decl] of Object.entries(zone.attrs ?? {})) {
        if (canSee(decl.visibility, viewer, pile.ref.seat)) {
          view.attrs[name] = cloneData(pile.attrs[name] ?? decl.initial, "attr");
        }
      }
      // Default-deny: a pile the viewer may learn nothing about is not listed at all.
      if (
        view.count === undefined &&
        view.cards === undefined &&
        view.backs === undefined &&
        Object.keys(view.attrs).length === 0
      ) {
        continue;
      }
      piles.push(view);
    }
  } finally {
    visEval.close();
  }

  const store: Record<string, Json> = {};
  for (const [id, decl] of ruleset.store) {
    const value = state.store[id] ?? null;
    if (decl.scope === "seat") {
      const visible: Record<string, Json> = {};
      for (const seat of state.seats) {
        if (canSee(decl.visibility, viewer, seat)) {
          visible[seat] = cloneData((value as Record<string, Json>)[seat] ?? null, "store");
        }
      }
      if (Object.keys(visible).length > 0) store[id] = visible;
    } else if (canSee(decl.visibility, viewer, undefined)) {
      store[id] = cloneData(value, "store");
    }
  }

  return {
    matchId: state.matchId,
    version: state.version,
    viewer,
    seats: [...state.seats],
    status: cloneData(state.status, "status"),
    piles,
    store,
  };
}

export type RedactedEvent =
  | {
      type: "move";
      card: CardId | null;
      back?: Record<string, Json>;
      from: PileRef | null;
      to: PileRef | null;
      at: "top" | "bottom";
    }
  | { type: "attr"; pile: PileRef; name: string; value: Json }
  | { type: "store"; id: string; seat?: Seat; value: Json }
  | { type: "reveal"; card: CardId; pile: PileRef }
  | { type: "shuffle"; pile: PileRef }
  | { type: "finish"; winners: Seat[]; reason: string };

/**
 * Leak-safe per-viewer event redaction (§A3). Returns `null` when the event
 * must be omitted from `viewer`'s stream:
 * - `op` events are always omitted (`null`).
 * - `store`, `attr`, `reveal` and `shuffle` are omitted outside `visibleTo`.
 * - `move` redacts `from` and `to` independently (`fromKnownTo`/`toKnownTo`);
 *   if neither endpoint is visible, returns `null`. Otherwise `card` is null
 *   outside `visibleTo`, with optional `back` metadata if `backVisibleTo` holds.
 * - Raw `KernelState.eventSeq` is stripped so viewers cannot infer the count
 *   of omitted hidden events; external stream sequencing belongs to the server
 *   (`streamSeq`).
 *
 * Returned objects are frozen and share nested frozen objects with `input`.
 */
export function redactEvent(input: KEvent | Frozen<KEvent>, viewer: Seat | null): Frozen<RedactedEvent> | null {
  const event = input as KEvent;
  switch (event.type) {
    case "op":
      return null;
    case "move": {
      const seeFrom = event.from !== null && inAudience(event.fromKnownTo, viewer);
      const seeTo = inAudience(event.toKnownTo, viewer);
      if (!seeFrom && !seeTo) return null;
      const card = inAudience(event.visibleTo, viewer) ? event.card : null;
      let back: Record<string, Json> | undefined;
      if (card === null) {
        const merged: Record<string, Json> = {};
        let hasAny = false;
        if (
          seeFrom &&
          event.fromBack !== undefined &&
          event.fromBackVisibleTo !== undefined &&
          inAudience(event.fromBackVisibleTo, viewer)
        ) {
          Object.assign(merged, event.fromBack);
          hasAny = true;
        }
        if (
          seeTo &&
          event.toBack !== undefined &&
          event.toBackVisibleTo !== undefined &&
          inAudience(event.toBackVisibleTo, viewer)
        ) {
          Object.assign(merged, event.toBack);
          hasAny = true;
        }
        if (hasAny) back = Object.freeze(merged);
      }
      return Object.freeze({
        type: "move",
        card,
        ...(back !== undefined ? { back } : {}),
        from: seeFrom ? event.from : null,
        to: seeTo ? event.to : null,
        at: event.at,
      }) as Frozen<RedactedEvent>;
    }
    case "attr": {
      if (!inAudience(event.visibleTo, viewer)) return null;
      return Object.freeze({
        type: "attr",
        pile: event.pile,
        name: event.name,
        value: event.value,
      }) as Frozen<RedactedEvent>;
    }
    case "store": {
      if (!inAudience(event.visibleTo, viewer)) return null;
      return Object.freeze({
        type: "store",
        id: event.id,
        ...(event.seat !== undefined ? { seat: event.seat } : {}),
        value: event.value,
      }) as Frozen<RedactedEvent>;
    }
    case "reveal": {
      if (!inAudience(event.visibleTo, viewer)) return null;
      return Object.freeze({
        type: "reveal",
        card: event.card,
        pile: event.pile,
      }) as Frozen<RedactedEvent>;
    }
    case "shuffle": {
      if (!inAudience(event.visibleTo, viewer)) return null;
      return Object.freeze({
        type: "shuffle",
        pile: event.pile,
      }) as Frozen<RedactedEvent>;
    }
    case "finish":
      return Object.freeze({
        type: "finish",
        winners: event.winners,
        reason: event.reason,
      }) as Frozen<RedactedEvent>;
  }
}
