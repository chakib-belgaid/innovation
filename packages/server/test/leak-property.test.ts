import { describe, expect, test } from "bun:test";
import {
  answer,
  loadRuleset,
  matchLegal,
  matchView,
  nextInt,
  project,
  redactEvent,
  reopen,
  seedToState,
  startMatch,
  submit,
  type Action,
  type CardId,
  type Ctx,
  type Json,
  type KernelState,
  type KEvent,
  type MatchRecord,
  type MatchView,
  type OpCtx,
  type PileRef,
  type PluginBundle,
  type RedactedEvent,
  type Ruleset,
  type Seat,
  type Visibility,
} from "@innovation/engine";
import { createServer, SqliteMatchStore } from "../src/index.ts";
import { createSynthRegistry, reqJson, setupJoinedMatch, SseTestClient } from "./fixtures.ts";
import { syntheticGamePlugin } from "./synthetic-game-plugin.ts";

// ---------------------------------------------------------------------------
// Independent Ground-Truth Leak Oracle (never reads redactEvent() to update state)
// ---------------------------------------------------------------------------

type AnyKEvent = Parameters<typeof redactEvent>[0];
type AnyRedactedEvent = NonNullable<ReturnType<typeof redactEvent>>;
type GroundTruthVisFn = (
  state: KernelState,
  ref: PileRef,
  viewer: Seat | null,
) => { cards: boolean; count: boolean };

function staticCanSee(vis: Visibility, viewer: Seat | null, owner?: Seat): boolean {
  if (vis === "all") return true;
  if (vis === "none") return false;
  return viewer !== null && owner !== undefined && viewer === owner;
}

function defaultGroundTruthVis(ruleset: Ruleset): GroundTruthVisFn {
  return (_state, ref, viewer) => {
    const zone = ruleset.zones.get(ref.zone);
    if (!zone) return { cards: false, count: false };
    return {
      cards: staticCanSee(zone.cards, viewer, ref.seat),
      count: staticCanSee(zone.count, viewer, ref.seat),
    };
  };
}

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      collectStrings(v, out);
    }
  }
  return out;
}

function pileKey(ref: PileRef): string {
  return `${ref.zone}|${ref.seat ?? ""}|${ref.key ?? ""}`;
}

class GroundTruthLeakOracle {
  readonly ruleset: Ruleset;
  readonly viewers: ReadonlyArray<Seat | null>;
  readonly visFn: GroundTruthVisFn;
  /** Ground-truth set of card IDs each viewer has ever legitimately seen. */
  readonly everKnown = new Map<Seat | null, Set<CardId>>();

  constructor(ruleset: Ruleset, seats: readonly Seat[], visFn?: GroundTruthVisFn) {
    this.ruleset = ruleset;
    this.viewers = [...seats, null];
    this.visFn = visFn ?? defaultGroundTruthVis(ruleset);
    for (const v of this.viewers) {
      this.everKnown.set(v, new Set());
    }
  }

  /**
   * Updates `everKnown` strictly from ground-truth `KernelState` + `ZoneDecl` + raw `KEvent`s.
   * Never consults `redactEvent()` or `matchView()` output (no circularity).
   */
  observeGroundTruth(state: KernelState, rawEvents: readonly AnyKEvent[], preState?: KernelState): void {
    // 1. Any card in a pile whose ground-truth visibility grants `cards` to `viewer`.
    for (const pile of Object.values(state.piles)) {
      for (const viewer of this.viewers) {
        if (this.visFn(state, pile.ref, viewer).cards) {
          const set = this.everKnown.get(viewer)!;
          for (const card of pile.cards) set.add(card);
        }
      }
    }

    // 2. Ground-truth raw events (reveal / move touching a ground-truth cards-visible pile).
    for (const ev of rawEvents) {
      if (ev.type === "reveal") {
        for (const viewer of this.viewers) {
          if (ev.visibleTo === "all" || (viewer !== null && ev.visibleTo.includes(viewer))) {
            this.everKnown.get(viewer)!.add(ev.card);
          }
        }
      } else if (ev.type === "move") {
        for (const viewer of this.viewers) {
          // Match OpCtx.move(): `from` visibility is evaluated pre-mutation, `to` post-mutation.
          const fromVisible = ev.from !== null && this.visFn(preState ?? state, ev.from, viewer).cards;
          const toVisible = this.visFn(state, ev.to, viewer).cards;
          if (fromVisible || toVisible) {
            this.everKnown.get(viewer)!.add(ev.card);
          }
        }
      }
    }
  }

  /**
   * Checks both current-pile secrecy AND transcript non-disclosure on a viewer's
   * `MatchView` + `legalActions` against ground-truth `KernelState`.
   */
  assertViewAndLegalClean(
    viewer: Seat | null,
    state: KernelState,
    view: MatchView,
    legalActions: readonly unknown[],
    contextLabel: string,
  ): void {
    const known = this.everKnown.get(viewer)!;

    // A. Current-pile secrecy: every returned PileView must match ground-truth visibility.
    const seenPiles = new Set<string>();
    for (const pv of view.piles) {
      const ref: PileRef = {
        zone: pv.zone,
        ...(pv.seat !== undefined ? { seat: pv.seat } : {}),
        ...(pv.key !== undefined ? { key: pv.key } : {}),
      };
      seenPiles.add(pileKey(ref));
      const zone = this.ruleset.zones.get(pv.zone);
      if (!zone) throw new Error(`[${contextLabel}] unknown zone ${pv.zone} in view`);
      const gt = this.visFn(state, ref, viewer);

      if (!gt.cards && pv.cards !== undefined) {
        throw new Error(
          `[${contextLabel}] LEAK (current-pile cards): viewer=${String(viewer)} saw cards in hidden pile ${pileKey(ref)}`,
        );
      }
      if (!gt.count && pv.count !== undefined) {
        throw new Error(
          `[${contextLabel}] LEAK (current-pile count): viewer=${String(viewer)} saw count in hidden pile ${pileKey(ref)}`,
        );
      }
      if (!gt.count && pv.backs !== undefined) {
        throw new Error(
          `[${contextLabel}] LEAK (current-pile backs): viewer=${String(viewer)} saw backs despite count=false in ${pileKey(ref)}`,
        );
      }
      if (pv.backs !== undefined) {
        if (!zone.backInfo || !staticCanSee(zone.backInfo, viewer, ref.seat)) {
          throw new Error(
            `[${contextLabel}] LEAK (backInfo unauthorized): viewer=${String(viewer)} saw backs in ${pileKey(ref)}`,
          );
        }
      }
      // Even if viewer previously knew a card ID, a hidden pile view must NEVER contain any card ID!
      if (!gt.cards) {
        for (const str of collectStrings(pv)) {
          if (this.ruleset.cards.has(str)) {
            throw new Error(
              `[${contextLabel}] LEAK (card id in hidden pile view): viewer=${String(viewer)} saw card ${str} inside ${pileKey(ref)}`,
            );
          }
        }
      }
    }

    // Default-deny check: piles where ground truth exposes nothing must not appear in view.piles.
    for (const pile of Object.values(state.piles)) {
      const gt = this.visFn(state, pile.ref, viewer);
      const zone = this.ruleset.zones.get(pile.ref.zone)!;
      const hasVisibleAttr = Object.values(zone.attrs ?? {}).some((a) =>
        staticCanSee(a.visibility, viewer, pile.ref.seat),
      );
      if (!gt.cards && !gt.count && !hasVisibleAttr && seenPiles.has(pileKey(pile.ref))) {
        throw new Error(
          `[${contextLabel}] LEAK (hidden pile listed): viewer=${String(viewer)} saw entry for ${pileKey(pile.ref)}`,
        );
      }
    }

    // B. Store secrecy: no unauthorized store entry or seat key.
    for (const [storeId, val] of Object.entries(view.store)) {
      const decl = this.ruleset.store.get(storeId);
      if (!decl) throw new Error(`[${contextLabel}] unknown store ${storeId} in view`);
      if (decl.scope === "shared") {
        if (!staticCanSee(decl.visibility, viewer, undefined)) {
          throw new Error(`[${contextLabel}] LEAK (shared store): viewer=${String(viewer)} saw ${storeId}`);
        }
      } else if (val !== null && typeof val === "object" && !Array.isArray(val)) {
        for (const seatKey of Object.keys(val)) {
          if (!staticCanSee(decl.visibility, viewer, seatKey)) {
            throw new Error(
              `[${contextLabel}] LEAK (seat store): viewer=${String(viewer)} saw ${storeId}[${seatKey}]`,
            );
          }
        }
      }
    }

    // C. Pending choice secrecy: non-choosers never see options/params.
    if (view.pending !== null) {
      if (viewer !== view.pending.seat) {
        const keys = Object.keys(view.pending).sort();
        if (keys.join(",") !== "index,own,prompt,seat" || view.pending.own !== false) {
          throw new Error(
            `[${contextLabel}] LEAK (non-chooser pending): viewer=${String(viewer)} saw keys=${keys.join(",")}`,
          );
        }
      }
    }

    // D. Transcript non-disclosure: no card ID outside `everKnown[viewer]` anywhere in view or legalActions!
    for (const str of collectStrings(view)) {
      if (this.ruleset.cards.has(str) && !known.has(str)) {
        throw new Error(
          `[${contextLabel}] LEAK (unseen card in view): viewer=${String(viewer)} saw unseen card ${str}`,
        );
      }
    }
    for (const str of collectStrings(legalActions)) {
      if (this.ruleset.cards.has(str) && !known.has(str)) {
        throw new Error(
          `[${contextLabel}] LEAK (unseen card in legalActions): viewer=${String(viewer)} saw unseen card ${str}`,
        );
      }
    }
  }

  /**
   * Checks a redacted event (NOT an SSE envelope wrapper!) for structural leaks
   * and unseen card IDs.
   */
  assertRedactedEventClean(
    viewer: Seat | null,
    redacted: AnyRedactedEvent | Record<string, unknown>,
    contextLabel: string,
  ): void {
    const known = this.everKnown.get(viewer)!;
    if (typeof (redacted as { type?: unknown }).type !== "string") {
      throw new Error(`[${contextLabel}] Expected inner RedactedEvent with string type`);
    }
    if ("seq" in redacted) {
      throw new Error(`[${contextLabel}] LEAK (raw seq): viewer=${String(viewer)} received event with raw seq`);
    }
    if ((redacted as { type?: string }).type === "op") {
      throw new Error(`[${contextLabel}] LEAK (op event): viewer=${String(viewer)} received internal op event`);
    }
    for (const str of collectStrings(redacted)) {
      if (this.ruleset.cards.has(str) && !known.has(str)) {
        throw new Error(
          `[${contextLabel}] LEAK (unseen card in event): viewer=${String(viewer)} saw unseen card ${str}`,
        );
      }
    }
  }

  /** Checks arbitrary SSE frame payloads (such as `notice` or `resync`) for unseen card IDs. */
  assertPayloadClean(viewer: Seat | null, payload: unknown, contextLabel: string): void {
    const known = this.everKnown.get(viewer)!;
    for (const str of collectStrings(payload)) {
      if (this.ruleset.cards.has(str) && !known.has(str)) {
        throw new Error(
          `[${contextLabel}] LEAK (unseen card in payload): viewer=${String(viewer)} saw unseen card ${str}`,
        );
      }
    }
  }
}

function pickRandomDecision(
  match: MatchRecord,
  rs: Ruleset,
  seats: readonly Seat[],
  pick: (n: number) => number,
): { kind: "action"; action: Action } | { kind: "answer"; seat: Seat; selected: string[] } {
  if (match.open) {
    const ch = match.open.pending;
    const enabled = ch.options.filter((o) => o.enabled).map((o) => o.id);
    const count = ch.min + (ch.max > ch.min ? pick(ch.max - ch.min + 1) : 0);
    const pool = [...enabled];
    const selected: string[] = [];
    for (let i = 0; i < count && pool.length > 0; i++) {
      const idx = pick(pool.length);
      selected.push(pool.splice(idx, 1)[0]!);
    }
    return { kind: "answer", seat: ch.seat, selected };
  }
  const allLegal = seats.flatMap((seat) => matchLegal(rs, match, seat) as Action[]);
  if (allLegal.length === 0) throw new Error("No legal actions in unfinished game");
  return { kind: "action", action: allLegal[pick(allLegal.length)]! };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Phase 4 — Independent ground-truth leak property suite (§A10–A11)", () => {
  test("kernel leak property: 8 full seeded 2–5 seat synthetic games run to finish leak-free for all seats and spectator (current-pile + transcript)", () => {
    const rs = loadRuleset([syntheticGamePlugin()]);
    const allSeats = ["alice", "bob", "carol", "dave", "erin"];

    for (let g = 0; g < 8; g++) {
      const seatCount = 2 + (g % 4); // 2, 3, 4, 5 seats
      const seats = allSeats.slice(0, seatCount);
      const started = startMatch(rs, { matchId: `leak-k-${g}`, seats, seed: `leak-seed-${g}` });
      let match = started.match;
      const oracle = new GroundTruthLeakOracle(rs, seats);
      oracle.observeGroundTruth(match.committed, started.events);

      let rng = seedToState(`leak-policy-${g}`);
      const pick = (n: number): number => {
        const step = nextInt(rng, n);
        rng = step.nextState;
        return step.value;
      };

      // Verify initial state + setup events for every seat and spectator.
      for (const viewer of oracle.viewers) {
        const view = matchView(rs, match, viewer);
        const legal = viewer === null ? [] : matchLegal(rs, match, viewer);
        oracle.assertViewAndLegalClean(viewer, match.committed, view, legal, `g=${g} setup`);
        for (const ev of started.events) {
          const red = redactEvent(ev, viewer);
          if (red) oracle.assertRedactedEventClean(viewer, red, `g=${g} setup-ev`);
        }
      }

      // Run full game to termination (high step bound).
      for (let step = 0; step < 2500 && !match.committed.status.finished; step++) {
        const preState = (match.open ? match.open.previewState : match.committed) as KernelState;
        const cmd = pickRandomDecision(match, rs, seats, pick);
        const res =
          cmd.kind === "action"
            ? submit(rs, match, cmd.action)
            : answer(rs, match, cmd.seat, cmd.selected);

        expect(["committed", "pending"]).toContain(res.outcome.status);
        match = res.match;
        const activeState = (match.open ? match.open.previewState : match.committed) as KernelState;
        const newEvents =
          res.outcome.status === "committed" || res.outcome.status === "pending"
            ? res.outcome.newEvents
            : [];

        oracle.observeGroundTruth(activeState, newEvents, preState);

        for (const viewer of oracle.viewers) {
          const view = matchView(rs, match, viewer);
          const legal = viewer === null ? [] : matchLegal(rs, match, viewer);
          oracle.assertViewAndLegalClean(viewer, activeState, view, legal, `g=${g} step=${step}`);
          for (const ev of newEvents) {
            const red = redactEvent(ev, viewer);
            if (red) oracle.assertRedactedEventClean(viewer, red, `g=${g} step=${step} ev`);
          }
        }
      }
      expect(match.committed.status.finished).toBe(true);
    }
  });

  test("negative anti-vacuity guard: planted leaks (unseen card, hidden-pile known card, backInfo leak, raw seq) kill the oracle", () => {
    const rs = loadRuleset([syntheticGamePlugin()]);
    const seats = ["alice", "bob"];
    const started = startMatch(rs, { matchId: "neg-leak", seats, seed: "neg-seed" });
    const match = started.match;
    const oracle = new GroundTruthLeakOracle(rs, seats);
    oracle.observeGroundTruth(match.committed, started.events);

    const bobHand = Object.values(match.committed.piles).find(
      (p) => p.ref.zone === "hand" && p.ref.seat === "bob",
    )!;
    const bobSecretCard = bobHand.cards[0]!;
    expect(oracle.everKnown.get("alice")!.has(bobSecretCard)).toBe(false);

    // 1. Unseen card planted into Alice's view -> oracle must throw!
    const cleanView = matchView(rs, match, "alice");
    const leakedView = structuredClone(cleanView) as MatchView;
    (leakedView.store as Record<string, Json>).turn = { leaked: bobSecretCard };
    expect(() => oracle.assertViewAndLegalClean("alice", match.committed, leakedView, [], "planted-view")).toThrow(
      /LEAK \(unseen card in view\)/,
    );

    // 2. Unseen card planted into a redacted event -> oracle must throw!
    expect(() =>
      oracle.assertRedactedEventClean(
        "alice",
        { type: "move", card: bobSecretCard, from: null, to: { zone: "hand", seat: "bob" }, at: "top" },
        "planted-event",
      ),
    ).toThrow(/LEAK \(unseen card in event\)/);

    // 3. Previously seen card planted inside a currently hidden pile view -> current-pile secrecy catches it!
    oracle.everKnown.get("alice")!.add(bobSecretCard);
    const hiddenPileLeak = structuredClone(cleanView) as MatchView;
    const bobHandView = hiddenPileLeak.piles.find((p) => p.zone === "hand" && p.seat === "bob")!;
    bobHandView.cards = [bobSecretCard];
    expect(() =>
      oracle.assertViewAndLegalClean("alice", match.committed, hiddenPileLeak, [], "planted-current-pile"),
    ).toThrow(/LEAK \(current-pile cards\)/);

    // 4. Unauthorized backInfo (`backs`) planted on a pile with no backInfo -> oracle catches it!
    const backLeakView = structuredClone(cleanView) as MatchView;
    const deckView = backLeakView.piles.find((p) => p.zone === "deck")!;
    deckView.backs = [{ age: 1 }];
    expect(() =>
      oracle.assertViewAndLegalClean("alice", match.committed, backLeakView, [], "planted-backinfo"),
    ).toThrow(/LEAK \(backInfo unauthorized\)/);

    // 5. Raw `seq` or `type: "op"` inside an SSE event payload's inner `event` object -> oracle catches both!
    const sseEnvelopeWithSeq = {
      streamSeq: 2,
      version: 1,
      provisional: false,
      resolutionId: null,
      event: { seq: 7, type: "shuffle", pile: { zone: "deck", key: "1" } },
    };
    expect(() =>
      oracle.assertRedactedEventClean("alice", sseEnvelopeWithSeq.event, "planted-seq"),
    ).toThrow(/LEAK \(raw seq\)/);
    expect(() =>
      oracle.assertRedactedEventClean("alice", { type: "op", op: "drawCard", caller: "synth" }, "planted-op"),
    ).toThrow(/LEAK \(op event\)/);
    // Passing an outer SSE envelope (lacking string `type`) fails fast instead of passing vacuously.
    expect(() =>
      oracle.assertRedactedEventClean("alice", sseEnvelopeWithSeq, "envelope-misuse"),
    ).toThrow(/Expected inner RedactedEvent/);
  });

  test("active illegal-command error indistinguishability: probing Bob's hand vs deck vs hidden pool produces identical errors", async () => {
    const srv = createServer({ registry: createSynthRegistry(), sseKeepAliveMs: 0 });
    try {
      const m = await setupJoinedMatch(srv.app, { seats: ["alice", "bob"], plugins: ["synth"] });

      // Complete initial_commit for Alice and Bob using their real legal actions.
      for (let i = 0; i < 2; i++) {
        const seat = i === 0 ? "alice" : "bob";
        const stateRes = await reqJson<{ version: number; legalActions: Action[] }>(
          srv.app,
          "GET",
          `/matches/${m.matchId}`,
          { token: m.tokens[seat] },
        );
        const act = stateRes.body.legalActions[0]!;
        const { seat: _s, ...bodyAct } = act as Record<string, unknown>;
        const step = await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
          token: m.tokens[seat],
          body: { commandId: `init-${i}`, expectedVersion: stateRes.body.version, action: bodyAct },
        });
        expect(step.status).toBe(200);
      }

      // Inspect ground-truth SQLite state via service replay/snapshot to locate hidden cards for probing.
      const store = srv.store as SqliteMatchStore;
      const snap = store.getLatestSnapshot(m.matchId)!;
      const gtState = snap.state;
      const activeIdx = (gtState.store.turn as { active: number }).active;
      const attacker = gtState.seats[activeIdx]!;
      const victim = gtState.seats[1 - activeIdx]!;

      const victimHandCard = Object.values(gtState.piles).find(
        (p) => p.ref.zone === "hand" && p.ref.seat === victim,
      )!.cards[0]!;
      const deckCard = Object.values(gtState.piles).find(
        (p) => p.ref.zone === "deck" && p.cards.length > 0,
      )!.cards[0]!;
      const poolCard = Object.values(gtState.piles).find(
        (p) => p.ref.zone === "pool" && p.cards.length > 0,
      )!.cards[0]!;

      const normalizeCardEcho = (payload: unknown, probedCard: string): unknown =>
        JSON.parse(JSON.stringify(payload).replaceAll(probedCard, "<PROBED_CARD>"));

      // Probe both POST /validate and POST /commands with illegal play of each hidden card + nonexistent card.
      const probe = async (card: string, tag: string) => {
        const val = await reqJson(srv.app, "POST", `/matches/${m.matchId}/validate`, {
          token: m.tokens[attacker],
          body: { action: { type: "play", card } },
        });
        const cmd = await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
          token: m.tokens[attacker],
          body: { commandId: `probe-${tag}`, expectedVersion: gtState.version, action: { type: "play", card } },
        });
        return {
          valStatus: val.status,
          valBody: normalizeCardEcho(val.body, card),
          cmdStatus: cmd.status,
          cmdBody: normalizeCardEcho(cmd.body, card),
        };
      };

      const pVictimHand = await probe(victimHandCard, "hand");
      const pDeck = await probe(deckCard, "deck");
      const pPool = await probe(poolCard, "pool");
      const pNonexistent = await probe("S999", "none");

      expect(pVictimHand.valStatus).toBe(200);
      expect(pVictimHand.cmdStatus).toBe(422);
      expect(pVictimHand).toEqual(pDeck);
      expect(pVictimHand).toEqual(pPool);
      expect(pVictimHand).toEqual(pNonexistent);
    } finally {
      srv.close();
    }
  });

  test("synthetic dynamic-visibility + backInfo + spectator (viewer: null) leak property across grant and expiry", () => {
    const bundle: PluginBundle = {
      manifest: {
        id: "dyn",
        version: "0.1.0",
        engineApi: "^0.1",
        zones: [
          {
            id: "vault",
            owner: "seat",
            keyed: false,
            cards: "none",
            count: "none",
            backInfo: "all",
            backFields: ["age", "tier"],
          },
          {
            id: "hand",
            owner: "seat",
            keyed: false,
            cards: "owner",
            count: "all",
            backInfo: "all",
            backFields: ["age"],
          },
          { id: "table", owner: "shared", keyed: false, cards: "all", count: "all" },
        ],
        store: [
          { id: "peekSeat", scope: "shared", visibility: "all", initial: null },
          { id: "showVaultCount", scope: "shared", visibility: "all", initial: false },
          { id: "secretFlag", scope: "seat", visibility: "owner", initial: 0 },
          { id: "kernelOnly", scope: "shared", visibility: "none", initial: "hidden_token" },
        ],
        ops: [
          { id: "spawnVault", handler: "opSpawnVault" },
          { id: "moveCard", handler: "opMoveCard" },
          { id: "setPeek", handler: "opSetPeek" },
          { id: "setVaultCount", handler: "opSetVaultCount" },
        ],
        actions: [
          { id: "move", handler: "actMove", validate: "allow" },
          { id: "setPeek", handler: "actSetPeek", validate: "allow" },
          { id: "setVaultCount", handler: "actSetVaultCount", validate: "allow" },
        ],
        setup: "setup",
        hooks: [{ id: "dyn.vis", point: "visibility", handler: "hVis", zones: ["vault"] }],
      },
      cards: [
        { id: "D1", age: 3, tier: "gold" },
        { id: "D2", age: 8, tier: "silver" },
        { id: "D3", age: 5, tier: "bronze" },
      ],
      handlers: {
        allow: () => null,
        setup: (ctx: Ctx) => {
          ctx.op("spawnVault", { card: "D1", seat: "alice" });
          ctx.op("spawnVault", { card: "D2", seat: "bob" });
          ctx.op("spawnVault", { card: "D3", seat: "bob" });
        },
        hVis: (ctx: Ctx, input: { seat?: Seat; viewer: Seat | null }) => {
          const peekSeat = ctx.store("peekSeat") as Seat | null;
          const showCount = ctx.store("showVaultCount") === true;
          if (peekSeat !== null && input.viewer === peekSeat) {
            return { cards: true, count: true };
          }
          if (showCount) {
            return { count: true };
          }
          return null;
        },
        opSpawnVault: (ctx: OpCtx, args: { card: CardId; seat: Seat }) => {
          ctx.spawn(args.card, { zone: "vault", seat: args.seat });
        },
        opMoveCard: (ctx: OpCtx, args: { card: CardId; from: PileRef; to: PileRef }) => {
          ctx.move(args.card, args.from, args.to);
        },
        opSetPeek: (ctx: OpCtx, args: { seat: Seat | null }) => {
          ctx.setStore("peekSeat", args.seat);
        },
        opSetVaultCount: (ctx: OpCtx, args: { on: boolean }) => {
          ctx.setStore("showVaultCount", args.on);
        },
        actMove: (ctx: Ctx, a: { card: CardId; from: PileRef; to: PileRef }) => {
          ctx.op("moveCard", { card: a.card, from: a.from, to: a.to });
        },
        actSetPeek: (ctx: Ctx, a: { target: Seat | null }) => {
          ctx.op("setPeek", { seat: a.target });
        },
        actSetVaultCount: (ctx: Ctx, a: { on: boolean }) => {
          ctx.op("setVaultCount", { on: a.on });
        },
      },
    };

    const rs = loadRuleset([bundle]);
    const seats = ["alice", "bob"];
    const gtVis: GroundTruthVisFn = (state, ref, viewer) => {
      if (ref.zone === "vault") {
        const peekSeat = state.store.peekSeat as Seat | null;
        const showCount = state.store.showVaultCount === true;
        if (peekSeat !== null && viewer === peekSeat) return { cards: true, count: true };
        if (showCount) return { cards: false, count: true };
        return { cards: false, count: false };
      }
      return defaultGroundTruthVis(rs)(state, ref, viewer);
    };

    const started = startMatch(rs, { matchId: "dyn-1", seats, seed: "dyn-seed" });
    let match = started.match;
    const oracle = new GroundTruthLeakOracle(rs, seats, gtVis);
    oracle.observeGroundTruth(match.committed, started.events);

    const checkAll = (label: string, events: readonly AnyKEvent[], preState?: KernelState) => {
      oracle.observeGroundTruth(match.committed, events, preState);
      for (const viewer of oracle.viewers) {
        const view = matchView(rs, match, viewer);
        oracle.assertViewAndLegalClean(viewer, match.committed, view, [], label);
        for (const ev of events) {
          const red = redactEvent(ev, viewer);
          if (red) oracle.assertRedactedEventClean(viewer, red, `${label}-ev`);
        }
      }
    };

    checkAll("initial-hidden", started.events);
    // Spectator (null) must see ZERO vaults initially (count=false -> no backs either).
    expect(project(rs, match.committed, null).piles).toEqual([]);

    // Step 1: Grant dynamic peek to Alice ONLY -> Alice sees D2/D3, Bob & spectator still see nothing!
    let pre = match.committed;
    let step = submit(rs, match, { type: "setPeek", seat: "alice", target: "alice" });
    expect(step.outcome.status).toBe("committed");
    match = step.match;
    checkAll("peek-alice-on", step.outcome.status === "committed" ? step.outcome.newEvents : [], pre);
    expect(project(rs, match.committed, "alice").piles.find((p) => p.zone === "vault" && p.seat === "bob")?.cards).toEqual([
      "D2",
      "D3",
    ]);
    expect(project(rs, match.committed, "bob").piles).toEqual([]);
    expect(project(rs, match.committed, null).piles).toEqual([]);

    // Step 2: Expire dynamic peek -> Alice's current view MUST immediately hide vault:bob again (current-pile secrecy!).
    pre = match.committed;
    step = submit(rs, match, { type: "setPeek", seat: "alice", target: null });
    match = step.match;
    checkAll("peek-expired", step.outcome.status === "committed" ? step.outcome.newEvents : [], pre);
    expect(project(rs, match.committed, "alice").piles).toEqual([]);

    // Step 3: Move D2 from hidden vault:bob -> hand:bob (visible count + backInfo, cards owner-only).
    // Vault is invisible (seeFrom=false), so vault's tier backField MUST NOT leak to Alice or spectator!
    pre = match.committed;
    step = submit(rs, match, {
      type: "move",
      seat: "bob",
      card: "D2",
      from: { zone: "vault", seat: "bob" },
      to: { zone: "hand", seat: "bob" },
    });
    match = step.match;
    const evs3 = step.outcome.status === "committed" ? step.outcome.newEvents : [];
    checkAll("vault-to-hand", evs3, pre);
    const specEv3 = evs3.map((e) => redactEvent(e, null)).filter(Boolean);
    expect(specEv3).toEqual([
      { type: "move", card: null, back: { age: 8 }, from: null, to: { zone: "hand", seat: "bob" }, at: "top" },
    ]);

    // Step 4: Turn showVaultCount on -> spectator sees vault backs ({ age, tier }) without seeing card IDs.
    pre = match.committed;
    step = submit(rs, match, { type: "setVaultCount", seat: "alice", on: true });
    match = step.match;
    checkAll("vault-count-on", step.outcome.status === "committed" ? step.outcome.newEvents : [], pre);
    const specView = project(rs, match.committed, null);
    expect(specView.piles.find((p) => p.zone === "vault" && p.seat === "bob")?.backs).toEqual([
      { age: 5, tier: "bronze" },
    ]);
    expect(specView.store).not.toHaveProperty("kernelOnly");
    expect(specView.store).not.toHaveProperty("secretFlag");
  });

  test("server HTTP + SSE leak property: full 2p and 3p synthetic games have zero card leaks, zero seed/rng.key leaks, and zero streamSeq gaps", async () => {
    const rs = loadRuleset([syntheticGamePlugin()]);

    for (const [gameIdx, seats] of [
      [0, ["alice", "bob"]],
      [1, ["alice", "bob", "carol"]],
    ] as const) {
      const srv = createServer({ registry: createSynthRegistry(), sseKeepAliveMs: 0 });
      try {
        const m = await setupJoinedMatch(srv.app, { seats: [...seats], plugins: ["synth"] });
        const store = srv.store as SqliteMatchStore;
        const matchRow = store.getMatch(m.matchId)!;
        const secretSeed = matchRow.seed;

        // Connect live SSE streams for every seat from match start.
        const streams: Record<Seat, SseTestClient> = {};
        const lastSeq: Record<Seat, number> = {};
        for (const seat of seats) {
          const conn = await SseTestClient.connect(srv.app, `/matches/${m.matchId}/stream`, m.tokens[seat]!);
          expect(conn.status).toBe(200);
          streams[seat] = conn.client!;
          const snapFrame = await conn.client!.nextEvent();
          expect(snapFrame.event).toBe("snapshot");
          lastSeq[seat] = snapFrame.id;
          expect(JSON.stringify(snapFrame.data)).not.toContain(secretSeed);
          expect(JSON.stringify(snapFrame.data)).not.toContain('"rng"');
        }

        const oracle = new GroundTruthLeakOracle(rs, seats);
        let rng = seedToState(`http-leak-${gameIdx}`);
        const pick = (n: number): number => {
          const st = nextInt(rng, n);
          rng = st.nextState;
          return st.value;
        };

        // Independent shadow kernel replay tracking exact ground-truth state & raw events (including mid-chain!).
        const shadowStart = startMatch(rs, { matchId: m.matchId, seats: [...seats], seed: secretSeed });
        let shadowMatch = shadowStart.match;
        const secretRngKeyJson = JSON.stringify(shadowStart.match.committed.rng.key);
        oracle.observeGroundTruth(shadowMatch.committed, shadowStart.events);

        // Drive full HTTP game to termination (high step bound).
        let cmdCounter = 0;
        let finished = false;
        for (let step = 0; step < 2500 && !finished; step++) {
          let chosenSeat: Seat | null = null;
          let chosenPayload: Record<string, unknown> | null = null;
          let shadowStep:
            | { kind: "action"; action: Action }
            | { kind: "answer"; seat: Seat; selected: string[] }
            | null = null;
          const snapshotsBySeat: Record<
            Seat,
            {
              version: number;
              streamSeq: number;
              view: MatchView;
              legalActions: unknown[];
              resolution: { resolutionId: string; choiceIndex: number } | null;
            }
          > = {};

          for (const seat of seats) {
            const getRes = await reqJson<{
              version: number;
              streamSeq: number;
              view: MatchView;
              legalActions: unknown[];
              resolution: { resolutionId: string; choiceIndex: number } | null;
            }>(srv.app, "GET", `/matches/${m.matchId}`, { token: m.tokens[seat] });
            expect(getRes.status).toBe(200);
            expect(getRes.rawText).not.toContain(secretSeed);
            expect(getRes.rawText).not.toContain('"rng"');
            expect(getRes.rawText).not.toContain(secretRngKeyJson);
            snapshotsBySeat[seat] = getRes.body;
            if (getRes.body.view.status.finished) {
              finished = true;
            }
          }
          if (finished) break;

          // Verify every seat's HTTP view & legalActions against ground-truth shadow state (committed OR mid-chain!).
          const gtState = (shadowMatch.open ? shadowMatch.open.previewState : shadowMatch.committed) as KernelState;
          for (const seat of seats) {
            oracle.assertViewAndLegalClean(
              seat,
              gtState,
              snapshotsBySeat[seat]!.view,
              snapshotsBySeat[seat]!.legalActions,
              `http g=${gameIdx} step=${step} seat=${seat}`,
            );
          }

          // Pick either pending answer or random legal action.
          const firstSnap = snapshotsBySeat[seats[0]!]!;
          if (firstSnap.resolution !== null) {
            for (const seat of seats) {
              const p = snapshotsBySeat[seat]!.view.pending;
              if (p && p.own) {
                chosenSeat = seat;
                const enabled = p.options.filter((o) => o.enabled).map((o) => o.id);
                const count = p.min + (p.max > p.min ? pick(p.max - p.min + 1) : 0);
                const pool = [...enabled];
                const selected: string[] = [];
                for (let k = 0; k < count && pool.length > 0; k++) {
                  selected.push(pool.splice(pick(pool.length), 1)[0]!);
                }
                chosenPayload = {
                  commandId: `cmd-${++cmdCounter}`,
                  resolutionId: firstSnap.resolution.resolutionId,
                  choiceIndex: firstSnap.resolution.choiceIndex,
                  selected,
                };
                shadowStep = { kind: "answer", seat, selected };
                break;
              }
            }
          } else {
            const candidates: Array<{ seat: Seat; action: Action; version: number }> = [];
            for (const seat of seats) {
              for (const act of snapshotsBySeat[seat]!.legalActions as Action[]) {
                candidates.push({ seat, action: act, version: snapshotsBySeat[seat]!.version });
              }
            }
            const picked = candidates[pick(candidates.length)]!;
            chosenSeat = picked.seat;
            const { seat: _omit, ...actionBody } = picked.action as Record<string, unknown>;
            chosenPayload = {
              commandId: `cmd-${++cmdCounter}`,
              expectedVersion: picked.version,
              action: actionBody,
            };
            shadowStep = { kind: "action", action: picked.action };
          }

          expect(chosenSeat).not.toBeNull();
          expect(shadowStep).not.toBeNull();
          const cmdRes = await reqJson<{
            version: number;
            streamSeq: number;
            view: MatchView;
            resolution: { resolutionId: string; choiceIndex: number } | null;
          }>(srv.app, "POST", `/matches/${m.matchId}/commands`, {
            token: m.tokens[chosenSeat!],
            body: chosenPayload,
          });
          expect(cmdRes.status).toBe(200);
          expect(cmdRes.rawText).not.toContain(secretSeed);
          expect(cmdRes.rawText).not.toContain('"rng"');
          expect(cmdRes.rawText).not.toContain(secretRngKeyJson);

          // Advance independent shadow kernel and update ground-truth oracle with raw kernel events.
          const preShadow = (shadowMatch.open ? shadowMatch.open.previewState : shadowMatch.committed) as KernelState;
          const shadowRes =
            shadowStep!.kind === "action"
              ? submit(rs, shadowMatch, shadowStep!.action)
              : answer(rs, shadowMatch, shadowStep!.seat, shadowStep!.selected);
          expect(["committed", "pending"]).toContain(shadowRes.outcome.status);
          shadowMatch = shadowRes.match;
          const nextShadow = (shadowMatch.open ? shadowMatch.open.previewState : shadowMatch.committed) as KernelState;
          const rawEvents =
            shadowRes.outcome.status === "committed" || shadowRes.outcome.status === "pending"
              ? (shadowRes.outcome.newEvents as unknown as readonly KEvent[])
              : [];
          oracle.observeGroundTruth(nextShadow, rawEvents, preShadow);

          // Also verify reopen() agrees with SQLite open_resolutions whenever mid-chain.
          if (cmdRes.body.resolution !== null) {
            const openRow = store.getOpenResolution(m.matchId)!;
            const reopened = reopen(rs, shadowMatch.committed, openRow.action, openRow.answers);
            expect(reopened.outcome.status).toBe("pending");
          }

          // Drain all newly emitted SSE events per seat: consecutive streamSeq + zero leaks!
          for (const seat of seats) {
            const latestSeq = store.getLatestStreamSeq(m.matchId, seat);
            while (lastSeq[seat]! < latestSeq) {
              const frame = await streams[seat]!.nextEvent();
              expect(frame.id).toBe(lastSeq[seat]! + 1);
              lastSeq[seat] = frame.id;
              const rawFrame = JSON.stringify(frame.data);
              expect(rawFrame).not.toContain(secretSeed);
              expect(rawFrame).not.toContain('"rng"');
              expect(rawFrame).not.toContain(secretRngKeyJson);
              if (frame.event === "event") {
                const innerEvent = frame.data.event as Record<string, unknown>;
                expect(innerEvent).toBeDefined();
                oracle.assertRedactedEventClean(seat, innerEvent, `sse g=${gameIdx} step=${step} seat=${seat}`);
                oracle.assertPayloadClean(seat, frame.data, `sse-env g=${gameIdx} step=${step} seat=${seat}`);
              } else {
                oracle.assertPayloadClean(seat, frame.data, `sse-${frame.event} g=${gameIdx} step=${step} seat=${seat}`);
              }
            }
          }
        }

        expect(finished).toBe(true);
        for (const seat of seats) {
          await streams[seat]!.close();
        }
      } finally {
        srv.close();
      }
    }
  });
});
