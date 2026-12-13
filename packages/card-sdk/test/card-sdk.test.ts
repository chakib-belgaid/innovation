import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  answer,
  loadRuleset,
  startMatch,
  submit,
  type CardId,
  type CardRecord,
  type Ctx,
  type HandlerFn,
  type NativePluginBundle,
  type OpCtx,
  type PileRef,
  type Seat,
} from "@innovation/engine";
import {
  allNonAchievementCards,
  CANONICAL_SET_ORDER,
  CARD_SDK_API_VERSION,
  CARD_SDK_CODE_HASH,
  CARD_SDK_VERSION,
  cardBonusValues,
  chooseCardValue,
  chooseColor,
  COLORS,
  confirm,
  CORE_ICONS,
  countVisibleSlotIcon,
  distinctValues,
  dogmaEffectHandlerNames,
  effectHandler,
  effectHandlerName,
  extremeCards,
  hasDogmaEffects,
  ICON_SLOTS,
  implementedCardsOf,
  isBundleCardImplemented,
  isCardImplemented,
  isCardSlotIconVisible,
  isDogmaEffectKind,
  isPileRef,
  isSdkApiCompatible,
  maybeSplay,
  returnAllInChosenOrder,
  selectTopNByValue,
  SPLAY_VISIBLE,
  uniqueLeader,
  valueOptions,
  visibleBonuses,
  visibleBonusPoints,
  visibleCardCount,
  visibleEchoCards,
  Z,
  type BaseRulesConfig,
  type CardData,
  type EffectInput,
  type EffectOutput,
  type Splay,
  type SubGameState,
} from "../src/index.ts";
import { computePluginCodeHash, computeSdkCodeHash, syncPluginCodeHash } from "../src/tooling.ts";
import sdkPkg from "../package.json";

const SDK_ROOT = resolve(import.meta.dir, "..");

/** Minimal synthetic fixture plugin implementing the base ops/queries that CardCtx talks to. */
function makeSdkHostPlugin(extraHandlers: Record<string, HandlerFn> = {}, extraCards: CardData[] = []): NativePluginBundle {
  const defaultConfig: BaseRulesConfig = {
    players: { min: 2, max: 5 },
    ages: { max: 11 },
    setup: { startingHandSize: 2, firstPlayerRule: "alphabetical" },
    turn: { actionsPerTurn: 2, firstTurnActionRule: "official" },
    achievements: {
      standardMaxAge: 10,
      costMultiplier: 5,
      targetByPlayerCount: { "2": 6, "3": 5, "4": 4, "5": 3 },
      specialEnabled: true,
      special: ["milestone_a"],
    },
    dogma: { shareBonusDraw: true, selfExecuteMaxDepth: 16 },
    victory: { byAchievements: true, deckExhaustion: "highest_score", cardEffectWins: true },
  };

  const cards: CardData[] = [
    {
      id: "S001",
      set: "synth",
      age: 1,
      value: 1,
      color: "red",
      featuredIcon: "castle",
      slots: { topLeft: "castle", bottomLeft: "castle", bottomCenter: "hex", bottomRight: "crown" },
      effects: [{ ordinal: 0, kind: "non_demand" }],
      order: 1,
      alphaRank: 1,
    },
    {
      id: "S002",
      set: "synth",
      age: 2,
      value: 5,
      color: "red",
      featuredIcon: "crown",
      slots: { topLeft: "bonus", bottomLeft: "echo", bottomCenter: "crown", bottomRight: "leaf" },
      bonusValue: 3,
      effects: [
        { ordinal: 0, kind: "echo" },
        { ordinal: 1, kind: "demand" },
      ],
      order: 2,
      alphaRank: 2,
    },
    {
      id: "S003",
      set: "synth",
      age: 3,
      value: 3,
      color: "blue",
      featuredIcon: null,
      slots: { topLeft: "bulb", bottomLeft: "bonus", bottomCenter: "bonus", bottomRight: "hex" },
      bonusValue: 4,
      slotBonusOverrides: { bottomCenter: 6 },
      effects: [{ ordinal: 0, kind: "karma" }],
      order: 3,
      alphaRank: 3,
    },
    {
      id: "S004",
      set: "synth",
      age: 1,
      value: 1,
      color: "green",
      featuredIcon: "leaf",
      slots: { topLeft: "leaf", bottomLeft: "leaf", bottomCenter: "hex", bottomRight: "crown" },
      effects: [],
      order: 4,
      alphaRank: 4,
    },
    {
      id: "S005",
      set: "synth",
      age: 4,
      value: 4,
      color: "yellow",
      featuredIcon: "leaf",
      slots: { topLeft: "leaf", bottomLeft: "crown", bottomCenter: "bulb", bottomRight: "hex" },
      effects: [{ ordinal: 0, kind: "non_demand" }],
      order: 5,
      alphaRank: 5,
    },
    ...extraCards,
  ];

  const handlers: Record<string, HandlerFn> = {
    setup(ctx: Ctx) {
      ctx.op("seedAll", {});
    },
    opSeedAll(ctx: OpCtx) {
      ctx.spawn("S001", Z.board("alice", "red"));
      ctx.spawn("S002", Z.board("alice", "red"));
      ctx.setAttr(Z.board("alice", "red"), "splay", "right");
      ctx.spawn("S003", Z.board("alice", "blue"));
      ctx.spawn("S004", Z.hand("alice"));
      ctx.spawn("S005", Z.deck(4));
      for (const extra of extraCards) {
        ctx.spawn(extra.id, Z.deck(extra.age));
      }
    },
    opDraw(ctx: OpCtx, args: { seat: Seat; age: number }) {
      const deck = ctx.pile(Z.deck(args.age)).cards;
      const top = deck[deck.length - 1];
      if (!top) return null;
      ctx.move(top, Z.deck(args.age), Z.hand(args.seat));
      return top;
    },
    opMeld(ctx: OpCtx, args: { seat: Seat; card: CardId }) {
      const card = ctx.card(args.card) as unknown as CardData;
      if (!ctx.pile(Z.hand(args.seat)).cards.includes(args.card)) return false;
      ctx.move(args.card, Z.hand(args.seat), Z.board(args.seat, card.color));
      return true;
    },
    opReturn(ctx: OpCtx, args: { seat: Seat; card: CardId }) {
      const card = ctx.card(args.card) as unknown as CardData;
      if (!ctx.pile(Z.hand(args.seat)).cards.includes(args.card)) return false;
      ctx.move(args.card, Z.hand(args.seat), Z.deck(card.age), "bottom");
      return true;
    },
    opSplay(ctx: OpCtx, args: { seat: Seat; color: string; direction: Splay }) {
      ctx.setAttr(Z.board(args.seat, args.color), "splay", args.direction);
      return true;
    },
    opBumpEpoch(ctx: OpCtx) {
      const cur = ctx.store<SubGameState>("subGameState");
      ctx.setStore("subGameState", { ...cur, epoch: cur.epoch + 1 });
      return true;
    },
    opEndGame(ctx: OpCtx, args: { winners: Seat[]; reason: string }) {
      ctx.finish(args.winners, args.reason);
      return true;
    },
    qConfig: () => defaultConfig,
    qEffectiveHand: (ctx: Ctx, input: { seat: Seat }) => ctx.pile(Z.hand(input.seat)).cards,
    qIconCount: (ctx: Ctx, input: { seat: Seat; icon: string }) =>
      COLORS.reduce((sum, color) => sum + countVisibleSlotIcon(ctx, input.seat, color, input.icon), 0),
    qScoreTotal: (ctx: Ctx, input: { seat: Seat }) =>
      ctx.pile(Z.score(input.seat)).cards.reduce((sum, id) => sum + (ctx.card(id) as unknown as CardData).age, 0),
    qAchievementCount: (ctx: Ctx, input: { seat: Seat }) => ctx.store<string[]>("specials", input.seat).length,
    allow: () => null,
    actRun(
      ctx: Ctx,
      action: {
        seat: Seat;
        handler: string;
        card?: CardId;
        valueDelta?: number;
        forceOptional?: boolean;
      },
    ) {
      const input: EffectInput = {
        card: action.card ?? "S001",
        ordinal: 0,
        actor: action.seat,
        activator: action.seat,
        demand: false,
        sharing: false,
        scope: {
          demandTransferred: false,
          demandReturned: false,
          data: {},
          depth: 0,
          selfExecute: false,
          ...(action.valueDelta !== undefined ? { valueDelta: action.valueDelta } : {}),
          ...(action.forceOptional ? { forceOptional: true } : {}),
        },
      };
      const out = ctx.invoke<EffectOutput>("synth", action.handler, input);
      return out;
    },
    "card.S001.0": effectHandler((c) => {
      c.setScopeData("ran", c.card);
    }),
    ...extraHandlers,
  };

  return {
    manifest: {
      id: "synth",
      version: "0.1.0",
      engineApi: "^0.1",
      zones: [
        { id: "deck", owner: "shared", keyed: true, cards: "none", count: "all" },
        { id: "achievementPool", owner: "shared", keyed: true, cards: "none", count: "all" },
        { id: "hand", owner: "seat", keyed: false, cards: "owner", count: "all" },
        { id: "score", owner: "seat", keyed: false, cards: "owner", count: "all" },
        {
          id: "board",
          owner: "seat",
          keyed: true,
          cards: "all",
          count: "all",
          attrs: { splay: { initial: "none", visibility: "all" } },
        },
        { id: "achievements", owner: "seat", keyed: true, cards: "none", count: "all" },
        { id: "junk", owner: "shared", keyed: true, cards: "none", count: "all" },
      ],
      store: [
        {
          id: "turn",
          scope: "shared",
          visibility: "all",
          initial: { phase: "playing", active: 0, actionsRemaining: 2, turnNumber: 1, turnsStarted: 1 },
        },
        { id: "eliminated", scope: "shared", visibility: "all", initial: [] },
        { id: "specialPool", scope: "shared", visibility: "all", initial: ["milestone_a"] },
        { id: "specials", scope: "seat", visibility: "all", initial: [] },
        { id: "junkedSpecials", scope: "shared", visibility: "all", initial: [] },
        { id: "subGameState", scope: "shared", visibility: "none", initial: { epoch: 0, depth: 0, skipAdvance: false } },
      ],
      ops: [
        { id: "seedAll", handler: "opSeedAll" },
        { id: "draw", handler: "opDraw" },
        { id: "meld", handler: "opMeld" },
        { id: "return", handler: "opReturn" },
        { id: "splay", handler: "opSplay" },
        { id: "bumpEpoch", handler: "opBumpEpoch" },
        { id: "endGame", handler: "opEndGame" },
      ],
      queries: [
        { id: "base.config", handler: "qConfig" },
        { id: "base.effectiveHand", handler: "qEffectiveHand" },
        { id: "base.iconCount", handler: "qIconCount" },
        { id: "base.scoreTotal", handler: "qScoreTotal" },
        { id: "base.achievementCount", handler: "qAchievementCount" },
      ],
      actions: [{ id: "run", handler: "actRun", validate: "allow" }],
      setup: "setup",
    },
    cards: cards as unknown as CardRecord[],
    handlers,
  };
}

describe("@innovation/card-sdk version, constants, and canonical implementation helpers", () => {
  test("exports matching version constants, SPLAY_VISIBLE, ICON_SLOTS, and fresh CARD_SDK_CODE_HASH", () => {
    expect(CARD_SDK_VERSION).toBe(sdkPkg.version);
    expect(CARD_SDK_API_VERSION).toBe(sdkPkg.version);
    expect(isSdkApiCompatible("^0.2")).toBe(true);
    expect(isSdkApiCompatible("^0.2.0")).toBe(true);
    expect(isSdkApiCompatible("^0.1")).toBe(false);
    expect(CARD_SDK_CODE_HASH).toBe(computeSdkCodeHash(join(SDK_ROOT, "src")));
    expect(ICON_SLOTS).toEqual(["topLeft", "topCenter", "topRight", "bottomLeft", "bottomCenter", "bottomRight"]);
    expect(SPLAY_VISIBLE.none).toEqual([]);
    expect(SPLAY_VISIBLE.left).toEqual(["topRight", "bottomRight"]);
    expect(SPLAY_VISIBLE.right).toEqual(["topLeft", "bottomLeft"]);
    expect(SPLAY_VISIBLE.up).toEqual(["bottomLeft", "bottomCenter", "bottomRight"]);
    expect(SPLAY_VISIBLE.aslant).toEqual(["topLeft", "bottomLeft", "bottomCenter", "bottomRight"]);
    expect(CANONICAL_SET_ORDER[0]).toBe("base");
    expect(isPileRef({ zone: "hand", seat: "alice" })).toBe(true);
    expect(isPileRef("hand")).toBe(false);
  });

  test("isBundleCardImplemented and implementedCardsOf match isCardImplemented (karma & zero-effect cards included)", () => {
    const bundle = makeSdkHostPlugin();
    const cards = bundle.cards as unknown as CardData[];
    const [s1, s2, s3, s4, s5] = cards;

    expect(isDogmaEffectKind("non_demand")).toBe(true);
    expect(isDogmaEffectKind("demand")).toBe(true);
    expect(isDogmaEffectKind("echo")).toBe(true);
    expect(isDogmaEffectKind("compel")).toBe(true);
    expect(isDogmaEffectKind("karma")).toBe(false);

    expect(hasDogmaEffects(s1!)).toBe(true);
    expect(hasDogmaEffects(s3!)).toBe(false); // karma-only
    expect(hasDogmaEffects(s4!)).toBe(false); // zero-effect

    expect(dogmaEffectHandlerNames(s2!)).toEqual([effectHandlerName("S002", 0), effectHandlerName("S002", 1)]);
    expect(dogmaEffectHandlerNames(s3!)).toEqual([]);

    // S001 has handler, S002 is missing its 2 dogma handlers, S003 is karma-only (implemented!),
    // S004 is zero-effect (implemented!), S005 is missing its dogma handler.
    expect(isBundleCardImplemented(s1!, bundle.handlers)).toBe(true);
    expect(isBundleCardImplemented(s2!, bundle.handlers)).toBe(false);
    expect(isBundleCardImplemented(s3!, bundle.handlers)).toBe(true);
    expect(isBundleCardImplemented(s4!, bundle.handlers)).toBe(true);
    expect(isBundleCardImplemented(s5!, bundle.handlers)).toBe(false);
    expect(implementedCardsOf(bundle).map((c) => c.id)).toEqual(["S001", "S003", "S004"]);

    // Own non-function / undefined properties must NOT count as implemented handlers.
    expect(isBundleCardImplemented(s1!, { "card.S001.0": undefined })).toBe(false);
    expect(isBundleCardImplemented(s1!, { "card.S001.0": "not-a-function" })).toBe(false);
    expect(isBundleCardImplemented(s1!, Object.create({ "card.S001.0": () => {} }))).toBe(false);

    // Source-only bundle (no native handlers) returns [].
    expect(implementedCardsOf({ manifest: bundle.manifest, source: "export {}" })).toEqual([]);
  });

  test("card-sdk runtime source stays free of node:* imports and printed card IDs", () => {
    const runtimeFiles = readdirSync(join(SDK_ROOT, "src")).filter((f) => f.endsWith(".ts") && f !== "tooling.ts");
    expect(runtimeFiles.length).toBeGreaterThanOrEqual(4);
    for (const file of runtimeFiles) {
      const src = readFileSync(join(SDK_ROOT, "src", file), "utf8");
      expect(src).not.toMatch(/from\s+["']node:/);
      expect(src).not.toMatch(/\b[BUECAFZ]\d{3}\b/);
    }
  });
});

describe("@innovation/card-sdk runtime CardCtx, helpers, valueDelta, and subGameState unwind", () => {
  test("board visibility, bonus calculations, cardValue, isCardImplemented, and pure helpers work end-to-end", () => {
    let observed: Record<string, unknown> = {};
    const bundle = makeSdkHostPlugin({
      probe: effectHandler((c) => {
        observed = {
          colors: c.colors(),
          coreIcons: c.coreIcons(),
          loadedSets: c.loadedSets(),
          isMyTurn: c.isMyTurn(),
          visibleRedCount: c.visibleCardCount("alice", "red"),
          visibleBlueCount: c.visibleCardCount("alice", "blue"),
          castleVisible: c.countVisibleSlotIcon("alice", "red", "castle"),
          s1CastleVisible: c.isCardSlotIconVisible("alice", "S001", "castle"),
          s1CrownVisible: c.isCardSlotIconVisible("alice", "S001", "crown"),
          bonuses: c.visibleBonuses("alice"),
          bonusPoints: c.visibleBonusPoints("alice"),
          s3CardBonuses: c.cardBonusValues("S003"),
          echoCards: c.visibleEchoCards("alice", "red"),
          s2FaceUp: c.cardValue("S002", true),
          s2FaceDown: c.cardValue("S002", false),
          s2HasDemand: c.hasDemand("S002"),
          s3HasEffects: c.hasEffects("S003"),
          extremeHighestFaceUp: extremeCards(c, ["S001", "S002", "S003"], "highest", true),
          extremeHighestFaceDown: extremeCards(c, ["S001", "S002", "S003"], "highest", false),
          top2: selectTopNByValue(c, ["S001", "S002", "S003", "S004"], 2, "highest", true),
          distinct: distinctValues(c, ["S001", "S002", "S003", "S004"], true),
          leader: uniqueLeader(
            [
              { id: "alice", value: 5 },
              { id: "bob", value: 3 },
            ],
            "max",
          ),
          tieLeader: uniqueLeader(
            [
              { id: "alice", value: 5 },
              { id: "bob", value: 5 },
            ],
            "max",
          ),
          allCards: allNonAchievementCards(c, "alice"),
          valOpts: valueOptions(1, 3),
          printedShifted: c.printedValue(4),
        };
      }),
      checkImpl: (ctx: Ctx) => ({
        scope: { demandTransferred: false, demandReturned: false, data: {} },
        requests: [],
        results: {
          S001: isCardImplemented(ctx, "S001"),
          S002: isCardImplemented(ctx, "S002"),
          S003: isCardImplemented(ctx, "S003"),
          S004: isCardImplemented(ctx, "S004"),
          S005: isCardImplemented(ctx, "S005"),
        },
      }),
      checkDirect: (ctx: Ctx) => {
        expect(visibleCardCount(ctx, "alice", "red")).toBe(2);
        expect(cardBonusValues(ctx, "S003")).toEqual([4, 6]);
        expect(visibleBonuses(ctx, "alice")).toEqual([3, 4, 6]);
        expect(visibleBonusPoints(ctx, "alice")).toBe(8); // max(6) + 3 - 1
        expect(visibleEchoCards(ctx, "alice", "red")).toEqual(["S002"]);
        expect(isCardSlotIconVisible(ctx, "alice", "S001", "castle")).toBe(true);
        expect(isCardSlotIconVisible(ctx, "alice", "S001", "crown")).toBe(false);
        return { scope: { demandTransferred: false, demandReturned: false, data: {} }, requests: [] };
      },
    });

    const rs = loadRuleset([bundle]);
    let { match } = startMatch(rs, { matchId: "sdk-1", seats: ["alice", "bob"], seed: "sdk-seed" });
    const step = submit(rs, match, { type: "run", seat: "alice", handler: "probe", valueDelta: 2 });
    expect(step.outcome.status).toBe("committed");
    expect(observed).toMatchObject({
      colors: COLORS,
      coreIcons: CORE_ICONS,
      loadedSets: ["synth"],
      isMyTurn: true,
      visibleRedCount: 2,
      visibleBlueCount: 1,
      castleVisible: 2, // S001 is splayed right -> topLeft + bottomLeft visible (both castle)
      s1CastleVisible: true,
      s1CrownVisible: false, // bottomRight is covered under right splay
      bonuses: [3, 4, 6],
      bonusPoints: 8,
      s3CardBonuses: [4, 6],
      echoCards: ["S002"],
      s2FaceUp: 5,
      s2FaceDown: 2,
      s2HasDemand: true,
      s3HasEffects: false,
      extremeHighestFaceUp: ["S002"],
      extremeHighestFaceDown: ["S003"],
      top2: { guaranteed: ["S002", "S003"], tied: [], needFromTied: 0 },
      distinct: [1, 3, 5],
      leader: "alice",
      tieLeader: null,
      valOpts: [{ id: "1" }, { id: "2" }, { id: "3" }],
      printedShifted: 6,
    });

    const directStep = submit(rs, step.match, { type: "run", seat: "alice", handler: "checkDirect" });
    expect(directStep.outcome.status).toBe("committed");

    const implStep = submit(rs, directStep.match, { type: "run", seat: "alice", handler: "checkImpl" });
    expect(implStep.outcome.status).toBe("committed");
  });

  test("confirm, chooseColor, chooseCardValue, maybeSplay, returnAllInChosenOrder, and subGameState epoch unwind", () => {
    let afterUnwindRan = false;
    let helperResults: Record<string, unknown> = {};
    const bundle = makeSdkHostPlugin({
      interactive: effectHandler((c) => {
        const ok = confirm(c, "go");
        const color = chooseColor(c, ["red", "blue"], { prompt: "pick_c" });
        const val = chooseCardValue(c, [2, 5, 2], { prompt: "pick_v" });
        const splayed = maybeSplay(c, ["red"], "up");
        const returned = returnAllInChosenOrder(c, "alice", c.hand("alice"));
        helperResults = { ok, color, val, splayed, returned };
      }),
      unwind: effectHandler((c) => {
        c.op("bumpEpoch", {});
        // Epoch changed inside runOp -> SubGameUnwindSentinel must unwind immediately before this line!
        afterUnwindRan = true;
      }),
    });

    const rs = loadRuleset([bundle]);
    const { match } = startMatch(rs, { matchId: "sdk-2", seats: ["alice", "bob"], seed: "sdk-seed-2" });

    // 1. Sub-game epoch unwind stops effect cleanly without faulting.
    const unwound = submit(rs, match, { type: "run", seat: "alice", handler: "unwind" });
    expect(unwound.outcome.status).toBe("committed");
    expect(afterUnwindRan).toBe(false);

    // 2. Interactive choice helpers + forceOptional auto-confirm.
    let m = submit(rs, match, { type: "run", seat: "alice", handler: "interactive", forceOptional: true }).match;
    // confirm auto-accepted because forceOptional=true -> first prompt is pick_c
    expect(m.open?.pending.prompt).toBe("S001.pick_c");
    m = answer(rs, m, "alice", ["red"]).match;
    expect(m.open?.pending.prompt).toBe("S001.pick_v");
    m = answer(rs, m, "alice", ["5"]).match;
    expect(m.open?.pending.prompt).toBe("S001.splay_up");
    const done = answer(rs, m, "alice", ["red"]);
    expect(done.outcome.status).toBe("committed");
    expect(helperResults).toEqual({
      ok: true,
      color: "red",
      val: 5,
      splayed: "red",
      returned: ["S004"],
    });
  });
});

describe("@innovation/card-sdk/tooling code-hash helpers", () => {
  test("computePluginCodeHash binds SDK digest + plugin sources and syncPluginCodeHash writes & verifies", () => {
    const dir = mkdtempSync(join(tmpdir(), "card-sdk-tooling-"));
    try {
      const srcDir = join(dir, "src");
      Bun.spawnSync(["mkdir", "-p", srcDir]);
      writeFileSync(join(srcDir, "index.ts"), "export const a = 1;\n");
      const h1 = computePluginCodeHash(srcDir, "demo");
      const h2 = computePluginCodeHash(srcDir, "demo", "different-sdk-digest");
      expect(h1).not.toBe(h2);

      // Write then check passes
      const written = syncPluginCodeHash({ pluginRoot: dir, pluginId: "demo", check: false });
      expect(written).toBe(h1);
      expect(syncPluginCodeHash({ pluginRoot: dir, pluginId: "demo", check: true })).toBe(h1);

      // Source edit makes --check fail loudly without leaking absolute dir path
      writeFileSync(join(srcDir, "index.ts"), "export const a = 2;\n");
      let errMsg = "";
      try {
        syncPluginCodeHash({ pluginRoot: dir, pluginId: "demo", check: true });
      } catch (e) {
        errMsg = (e as Error).message;
      }
      expect(errMsg).toContain("Stale demo plugin digest");
      expect(errMsg).not.toContain(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
