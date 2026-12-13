import {
  hashData,
  type Action,
  type CardId,
  type CardRecord,
  type Ctx,
  type HandlerFn,
  type Json,
  type Manifest,
  type NativePluginBundle,
  type OpCtx,
  type PileRef,
  type Seat,
} from "@innovation/engine";

interface SynthCard extends CardRecord {
  id: string;
  value: number;
  rank: number;
}

export interface SynthConfig {
  players: { min: number; max: number };
  setup: {
    startingHandSize: number;
    firstPlayerRule: "alphabetical" | "random" | "host_first";
  };
  turn: {
    actionsPerTurn: number;
    firstTurnActionRule: "official" | "always_one" | "two_actions";
  };
  scoring: {
    targetScore: number;
    allowPoolClaim: boolean;
  };
  victory: {
    byScoreTarget: boolean;
    deckExhaustion: "highest_score" | "most_cards";
  };
}

interface TurnState {
  phase: "setup" | "playing";
  active: number;
  actionsRemaining: number;
  turnNumber: number;
}

const DEFAULT_CONFIG: SynthConfig = {
  players: { min: 2, max: 5 },
  setup: { startingHandSize: 2, firstPlayerRule: "alphabetical" },
  turn: { actionsPerTurn: 2, firstTurnActionRule: "official" },
  scoring: { targetScore: 8, allowPoolClaim: true },
  victory: { byScoreTarget: true, deckExhaustion: "highest_score" },
};

const CONFIG_SCHEMA: Json = {
  type: "object",
  additionalProperties: false,
  required: ["players", "setup", "turn", "scoring", "victory"],
  properties: {
    players: {
      type: "object",
      additionalProperties: false,
      required: ["min", "max"],
      properties: {
        min: { type: "integer", minimum: 2, maximum: 5 },
        max: { type: "integer", minimum: 2, maximum: 5 },
      },
    },
    setup: {
      type: "object",
      additionalProperties: false,
      required: ["startingHandSize", "firstPlayerRule"],
      properties: {
        startingHandSize: { type: "integer", minimum: 1, maximum: 4 },
        firstPlayerRule: { type: "string", enum: ["alphabetical", "random", "host_first"] },
      },
    },
    turn: {
      type: "object",
      additionalProperties: false,
      required: ["actionsPerTurn", "firstTurnActionRule"],
      properties: {
        actionsPerTurn: { type: "integer", minimum: 1, maximum: 3 },
        firstTurnActionRule: { type: "string", enum: ["official", "always_one", "two_actions"] },
      },
    },
    scoring: {
      type: "object",
      additionalProperties: false,
      required: ["targetScore", "allowPoolClaim"],
      properties: {
        targetScore: { type: "integer", minimum: 3, maximum: 20 },
        allowPoolClaim: { type: "boolean" },
      },
    },
    victory: {
      type: "object",
      additionalProperties: false,
      required: ["byScoreTarget", "deckExhaustion"],
      properties: {
        byScoreTarget: { type: "boolean" },
        deckExhaustion: { type: "string", enum: ["highest_score", "most_cards"] },
      },
    },
  },
};

const DECK: PileRef = { zone: "deck" };
const POOL: PileRef = { zone: "pool" };
const handRef = (seat: Seat): PileRef => ({ zone: "hand", seat });
const scoreRef = (seat: Seat): PileRef => ({ zone: "score", seat });
const boardRef = (seat: Seat): PileRef => ({ zone: "board", seat });

const SYNTH_CARDS: SynthCard[] = Array.from({ length: 44 }, (_, i) => ({
  id: `S${String(i + 1).padStart(2, "0")}`,
  value: (i % 5) + 1,
  rank: i + 1,
}));

function cardData(ctx: Ctx, id: CardId): SynthCard {
  return ctx.card(id) as unknown as SynthCard;
}

function scoreOf(ctx: Ctx, seat: Seat): number {
  return ctx.pile(scoreRef(seat)).cards.reduce((sum, id) => sum + cardData(ctx, id).value, 0);
}

function requireKeyString(ctx: Ctx, value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{1,64}$/.test(value)) {
    ctx.reject("INVALID_PARAM", { field });
  }
  return value as string;
}

function assertPlayingTurn(ctx: Ctx, seat: Seat): TurnState {
  const turn = ctx.store<TurnState>("turn");
  if (turn.phase !== "playing") ctx.reject("WRONG_PHASE", { phase: turn.phase });
  if (ctx.seats()[turn.active] !== seat) ctx.reject("NOT_YOUR_TURN", { active: ctx.seats()[turn.active]! });
  return turn;
}

/**
 * Minimal self-contained synthetic game plugin for engine/server test suites:
 * - 2–5 players with simultaneous hidden `initial_commit` setup phase
 * - Hidden `deck` & `pool`, owner-only `hand` & `score`, public `board` with `stance` attr
 * - Multi-step `ctx.choose()` chain on high-value `play` (actor + next seat)
 * - Schema-validated config options and guaranteed finite termination
 */
export function syntheticGamePlugin(options: { codeHash?: string } = {}): NativePluginBundle {
  const manifest: Manifest = {
    id: "synth",
    version: "0.1.0",
    engineApi: "^0.1",
    zones: [
      { id: "deck", owner: "shared", keyed: false, cards: "none", count: "all" },
      { id: "pool", owner: "shared", keyed: false, cards: "none", count: "all" },
      { id: "hand", owner: "seat", keyed: false, cards: "owner", count: "all" },
      { id: "score", owner: "seat", keyed: false, cards: "owner", count: "all" },
      {
        id: "board",
        owner: "seat",
        keyed: false,
        cards: "all",
        count: "all",
        attrs: { stance: { initial: "flat", visibility: "all" } },
      },
    ],
    store: [
      {
        id: "turn",
        scope: "shared",
        visibility: "all",
        initial: { phase: "setup", active: 0, actionsRemaining: 0, turnNumber: 0 },
      },
      { id: "setupCommit", scope: "seat", visibility: "owner", initial: null },
      { id: "setupCommitted", scope: "seat", visibility: "all", initial: false },
    ],
    ops: [
      { id: "setupDeal", handler: "opSetupDeal" },
      { id: "commitSetup", handler: "opCommitSetup" },
      { id: "revealSetup", handler: "opRevealSetup" },
      { id: "drawCard", handler: "opDrawCard" },
      { id: "playCard", handler: "opPlayCard" },
      { id: "setStance", handler: "opSetStance" },
      { id: "bankCard", handler: "opBankCard" },
      { id: "claimPool", handler: "opClaimPool" },
      { id: "spendAndAdvance", handler: "opSpendAndAdvance" },
      { id: "checkScoreWin", handler: "opCheckScoreWin" },
    ],
    actions: [
      { id: "initial_commit", handler: "actInitialCommit", validate: "valInitialCommit" },
      { id: "draw", handler: "actDraw", validate: "valDraw" },
      { id: "play", handler: "actPlay", validate: "valPlay" },
      { id: "bank", handler: "actBank", validate: "valBank" },
      { id: "claim_pool", handler: "actClaimPool", validate: "valClaimPool" },
    ],
    setup: "setup",
    legal: "legal",
  };

  function resolveDeckExhaustionWinners(ctx: OpCtx): Seat[] {
    const cfg = ctx.config<SynthConfig>();
    const seats = ctx.seats();
    const metric = (seat: Seat) =>
      cfg.victory.deckExhaustion === "highest_score" ? scoreOf(ctx, seat) : ctx.pile(boardRef(seat)).cards.length;
    const best = Math.max(...seats.map(metric));
    return seats.filter((s) => metric(s) === best);
  }

  const handlers: Record<string, HandlerFn> = {
    setup(ctx: Ctx) {
      const cfg = ctx.config<SynthConfig>();
      const count = ctx.seats().length;
      if (count < cfg.players.min || count > cfg.players.max) {
        ctx.reject("INVALID_PLAYER_COUNT", { count });
      }
      ctx.op("setupDeal", {});
    },

    opSetupDeal(ctx: OpCtx) {
      const cfg = ctx.config<SynthConfig>();
      for (const card of SYNTH_CARDS) {
        ctx.spawn(card.id, DECK);
      }
      ctx.shuffle(DECK);
      // Reserve 4 hidden pool cards
      for (let i = 0; i < 4; i++) {
        const top = ctx.pile(DECK).cards.at(-1);
        if (top) ctx.move(top, DECK, POOL);
      }
      for (const seat of ctx.seats()) {
        for (let i = 0; i < cfg.setup.startingHandSize; i++) {
          const top = ctx.pile(DECK).cards.at(-1);
          if (top) ctx.move(top, DECK, handRef(seat));
        }
      }
    },

    opCommitSetup(ctx: OpCtx, args: { seat: Seat; card: CardId }) {
      ctx.setStore("setupCommit", args.card, args.seat);
      ctx.setStore("setupCommitted", true, args.seat);
    },

    opRevealSetup(ctx: OpCtx) {
      const cfg = ctx.config<SynthConfig>();
      const seats = ctx.seats();
      const committed: Array<{ seat: Seat; card: CardId; rank: number }> = [];
      for (const seat of seats) {
        const card = ctx.store<CardId>("setupCommit", seat);
        ctx.move(card, handRef(seat), boardRef(seat));
        ctx.setStore("setupCommit", null, seat);
        committed.push({ seat, card, rank: cardData(ctx, card).rank });
      }

      let firstIdx = 0;
      if (cfg.setup.firstPlayerRule === "alphabetical") {
        committed.sort((a, b) => a.rank - b.rank);
        firstIdx = seats.indexOf(committed[0]!.seat);
      } else if (cfg.setup.firstPlayerRule === "random") {
        firstIdx = ctx.randomInt(seats.length);
      }

      const firstActions =
        cfg.turn.firstTurnActionRule === "two_actions"
          ? cfg.turn.actionsPerTurn
          : cfg.turn.firstTurnActionRule === "always_one"
            ? 1
            : seats.length <= 2
              ? 1
              : Math.min(1, cfg.turn.actionsPerTurn);

      ctx.setStore("turn", {
        phase: "playing",
        active: firstIdx,
        actionsRemaining: firstActions,
        turnNumber: 1,
      });
    },

    opDrawCard(ctx: OpCtx, args: { seat: Seat }) {
      const top = ctx.pile(DECK).cards.at(-1);
      if (!top) {
        ctx.finish(resolveDeckExhaustionWinners(ctx), "deck_exhaustion");
      }
      ctx.move(top!, DECK, handRef(args.seat));
      return top!;
    },

    opPlayCard(ctx: OpCtx, args: { seat: Seat; card: CardId }) {
      ctx.move(args.card, handRef(args.seat), boardRef(args.seat));
    },

    opSetStance(ctx: OpCtx, args: { seat: Seat; stance: string }) {
      ctx.setAttr(boardRef(args.seat), "stance", args.stance);
    },

    opBankCard(ctx: OpCtx, args: { seat: Seat; card: CardId }) {
      ctx.move(args.card, handRef(args.seat), scoreRef(args.seat));
    },

    opClaimPool(ctx: OpCtx, args: { seat: Seat }) {
      const top = ctx.pile(POOL).cards.at(-1);
      if (!top) return false;
      ctx.move(top, POOL, scoreRef(args.seat));
      return true;
    },

    opCheckScoreWin(ctx: OpCtx, args: { seat: Seat }) {
      const cfg = ctx.config<SynthConfig>();
      if (cfg.victory.byScoreTarget && scoreOf(ctx, args.seat) >= cfg.scoring.targetScore) {
        ctx.finish([args.seat], "score_target");
      }
    },

    opSpendAndAdvance(ctx: OpCtx) {
      const cfg = ctx.config<SynthConfig>();
      const turn = ctx.store<TurnState>("turn");
      const remaining = turn.actionsRemaining - 1;
      if (remaining > 0) {
        ctx.setStore("turn", { ...turn, actionsRemaining: remaining });
        return;
      }
      const nextActive = (turn.active + 1) % ctx.seats().length;
      const nextTurnNumber = turn.turnNumber + 1;
      const nextActions =
        nextTurnNumber === 2 && cfg.turn.firstTurnActionRule === "official" && ctx.seats().length >= 4
          ? 1
          : cfg.turn.actionsPerTurn;
      ctx.setStore("turn", {
        phase: "playing",
        active: nextActive,
        actionsRemaining: nextActions,
        turnNumber: nextTurnNumber,
      });
    },

    legal(ctx: Ctx, input: { seat: Seat }): Action[] {
      const turn = ctx.store<TurnState>("turn");
      if (turn.phase === "setup") {
        if (ctx.store<boolean>("setupCommitted", input.seat)) return [];
        return ctx.pile(handRef(input.seat)).cards.map((card) => ({
          type: "initial_commit",
          seat: input.seat,
          card,
        }));
      }
      if (ctx.seats()[turn.active] !== input.seat) return [];
      const actions: Action[] = [{ type: "draw", seat: input.seat }];
      for (const card of ctx.pile(handRef(input.seat)).cards) {
        actions.push({ type: "play", seat: input.seat, card });
        actions.push({ type: "bank", seat: input.seat, card });
      }
      const cfg = ctx.config<SynthConfig>();
      if (
        cfg.scoring.allowPoolClaim &&
        ctx.pile(POOL).cards.length > 0 &&
        ctx.pile(boardRef(input.seat)).cards.length >= 2
      ) {
        actions.push({ type: "claim_pool", seat: input.seat });
      }
      return actions;
    },

    valInitialCommit(ctx: Ctx, action: Action) {
      const turn = ctx.store<TurnState>("turn");
      if (turn.phase !== "setup") ctx.reject("WRONG_PHASE", { phase: turn.phase });
      if (ctx.store<boolean>("setupCommitted", action.seat)) ctx.reject("ALREADY_COMMITTED");
      const card = requireKeyString(ctx, action.card, "card");
      if (!ctx.pile(handRef(action.seat)).cards.includes(card)) {
        ctx.reject("CARD_NOT_IN_HAND", { card });
      }
    },

    actInitialCommit(ctx: Ctx, action: Action) {
      handlers.valInitialCommit!(ctx as never, action as never);
      ctx.op("commitSetup", { seat: action.seat, card: action.card });
      if (ctx.seats().every((s) => ctx.store<boolean>("setupCommitted", s))) {
        ctx.op("revealSetup", {});
      }
    },

    valDraw(ctx: Ctx, action: Action) {
      assertPlayingTurn(ctx, action.seat);
    },

    actDraw(ctx: Ctx, action: Action) {
      assertPlayingTurn(ctx, action.seat);
      ctx.op("drawCard", { seat: action.seat });
      ctx.op("spendAndAdvance", {});
    },

    valPlay(ctx: Ctx, action: Action) {
      assertPlayingTurn(ctx, action.seat);
      const card = requireKeyString(ctx, action.card, "card");
      if (!ctx.pile(handRef(action.seat)).cards.includes(card)) {
        ctx.reject("CARD_NOT_IN_HAND", { card });
      }
    },

    actPlay(ctx: Ctx, action: Action) {
      handlers.valPlay!(ctx as never, action as never);
      const card = action.card as CardId;
      ctx.op("playCard", { seat: action.seat, card });

      // High-value cards open a 2-step multi-seat decision chain (provisional views + answers).
      if (cardData(ctx, card).value >= 4) {
        const [choice] = ctx.choose({
          seat: action.seat,
          prompt: "synth.play_bonus",
          options: [{ id: "raise" }, { id: "draw_extra" }],
          min: 1,
          max: 1,
        });
        if (choice === "raise") {
          ctx.op("setStance", { seat: action.seat, stance: "raised" });
        } else {
          ctx.op("drawCard", { seat: action.seat });
        }

        const seats = ctx.seats();
        const nextSeat = seats[(seats.indexOf(action.seat) + 1) % seats.length]!;
        const nextHand = ctx.pile(handRef(nextSeat)).cards;
        if (nextHand.length > 0) {
          const [resp] = ctx.choose({
            seat: nextSeat,
            prompt: "synth.opp_react",
            options: [{ id: "pass" }, { id: "bank_first" }],
            min: 1,
            max: 1,
          });
          if (resp === "bank_first") {
            ctx.op("bankCard", { seat: nextSeat, card: nextHand[0]! });
            ctx.op("checkScoreWin", { seat: nextSeat });
          }
        }
      }

      ctx.op("spendAndAdvance", {});
    },

    valBank(ctx: Ctx, action: Action) {
      assertPlayingTurn(ctx, action.seat);
      const card = requireKeyString(ctx, action.card, "card");
      if (!ctx.pile(handRef(action.seat)).cards.includes(card)) {
        ctx.reject("CARD_NOT_IN_HAND", { card });
      }
    },

    actBank(ctx: Ctx, action: Action) {
      handlers.valBank!(ctx as never, action as never);
      ctx.op("bankCard", { seat: action.seat, card: action.card });
      ctx.op("checkScoreWin", { seat: action.seat });
      ctx.op("spendAndAdvance", {});
    },

    valClaimPool(ctx: Ctx, action: Action) {
      assertPlayingTurn(ctx, action.seat);
      const cfg = ctx.config<SynthConfig>();
      if (!cfg.scoring.allowPoolClaim) ctx.reject("POOL_DISABLED");
      if (ctx.pile(POOL).cards.length === 0) ctx.reject("POOL_EMPTY");
      if (ctx.pile(boardRef(action.seat)).cards.length < 2) ctx.reject("BOARD_TOO_SMALL");
    },

    actClaimPool(ctx: Ctx, action: Action) {
      handlers.valClaimPool!(ctx as never, action as never);
      ctx.op("claimPool", { seat: action.seat });
      ctx.op("checkScoreWin", { seat: action.seat });
      ctx.op("spendAndAdvance", {});
    },
  };

  return {
    manifest,
    cards: SYNTH_CARDS,
    config: DEFAULT_CONFIG as unknown as Json,
    configSchema: CONFIG_SCHEMA,
    codeHash: options.codeHash ?? hashData("synthetic-game-plugin-v1"),
    handlers,
  };
}
