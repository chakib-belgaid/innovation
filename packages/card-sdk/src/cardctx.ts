import type { CardId, Ctx, Json, PileRef, PileSnapshot, Seat } from "@innovation/engine";
import {
  CANONICAL_SET_ORDER,
  cardOf,
  COLORS,
  CORE_ICONS,
  effectHandlerName,
  effectsOf,
  hasDogmaEffects,
  isCardImplemented,
  isPileRef,
  SPLAY_VISIBLE,
  Z,
  type BaseRulesConfig,
  type Dest,
  type DogmaRequest,
  type DrawOptions,
  type DrawPurpose,
  type EffectInput,
  type EffectOutput,
  type ExchangeZone,
  type ScopeState,
  type Source,
  type Splay,
  type SubGameState,
  type TurnState,
} from "./types.js";

/** The age the chain rule draws into a seat's achievements. */
const CHAIN_ACHIEVEMENT_AGE = 11;

/** Internal sentinel thrown inside `CardCtx` when a sub-game boundary changes `subGameState.epoch`. */
class SubGameUnwindSentinel {
  readonly __subGameUnwind = true;
}

/** Reads `base`'s sub-game lifecycle state (`{ epoch, depth, skipAdvance }`). */
export function subGameStateOf(ctx: Ctx): SubGameState {
  return ctx.store<SubGameState>("subGameState");
}

function eliminatedSeats(ctx: Ctx): Seat[] {
  return ctx.store<Seat[]>("eliminated");
}

function isEliminated(ctx: Ctx, seat: Seat): boolean {
  return eliminatedSeats(ctx).includes(seat);
}

function activeSeats(ctx: Ctx): Seat[] {
  const out = new Set(eliminatedSeats(ctx));
  return ctx.seats().filter((s) => !out.has(s));
}

function opponentsInTurnOrder(ctx: Ctx, seat: Seat): Seat[] {
  const seats = ctx.seats();
  const i = seats.indexOf(seat);
  const ordered: Seat[] = [];
  for (let offset = 1; offset < seats.length; offset++) {
    const other = seats[(i + offset) % seats.length]!;
    if (!isEliminated(ctx, other)) ordered.push(other);
  }
  return ordered;
}

function boardPile(ctx: Ctx, seat: Seat, color: string): { cards: CardId[]; splay: Splay } {
  const pile = ctx.pile(Z.board(seat, color));
  return { cards: pile.cards, splay: pile.attrs.splay as Splay };
}

function topCardsOf(ctx: Ctx, seat: Seat): Array<{ color: string; card: CardId }> {
  const out: Array<{ color: string; card: CardId }> = [];
  for (const color of COLORS) {
    const cards = boardPile(ctx, seat, color).cards;
    const top = cards[cards.length - 1];
    if (top !== undefined) out.push({ color, card: top });
  }
  return out;
}

function topCardOf(ctx: Ctx, seat: Seat, color: string): CardId | null {
  const cards = boardPile(ctx, seat, color).cards;
  return cards[cards.length - 1] ?? null;
}

function highestTopOf(ctx: Ctx, seat: Seat): number {
  let highest = 0;
  for (const { card } of topCardsOf(ctx, seat)) {
    highest = Math.max(highest, cardOf(ctx, card).value);
  }
  return highest;
}

function pileHasIcon(ctx: Ctx, seat: Seat, color: string, icon: string): boolean {
  if (icon === "hex") return false;
  return countVisibleSlotIcon(ctx, seat, color, icon) > 0;
}

/** Number of visible cards in one board pile (0 if empty, 1 if unsplayed, pile length if splayed). */
export function visibleCardCount(ctx: Ctx, seat: Seat, color: string): number {
  const { cards, splay } = boardPile(ctx, seat, color);
  if (cards.length === 0) return 0;
  return splay === "none" ? 1 : cards.length;
}

export function countVisibleSlotIcon(ctx: Ctx, seat: Seat, color: string, icon: string): number {
  const { cards, splay } = boardPile(ctx, seat, color);
  let count = 0;
  for (let index = 0; index < cards.length; index++) {
    const card = cardOf(ctx, cards[index]!);
    const isTop = index === cards.length - 1;
    const slots = isTop
      ? Object.keys(card.slots)
      : (SPLAY_VISIBLE[splay] ?? []).filter((slot) => slot in card.slots);
    for (const slot of slots) {
      if (card.slots[slot] === icon) count++;
    }
  }
  return count;
}

/** Whether `cardId` is on `seat`'s board and has `icon` in a slot visible under its pile's splay. */
export function isCardSlotIconVisible(ctx: Ctx, seat: Seat, cardId: CardId, icon: string): boolean {
  const card = cardOf(ctx, cardId);
  const { cards, splay } = boardPile(ctx, seat, card.color);
  const index = cards.indexOf(cardId);
  if (index === -1) return false;
  const isTop = index === cards.length - 1;
  const slots = isTop
    ? Object.keys(card.slots)
    : (SPLAY_VISIBLE[splay] ?? []).filter((slot) => slot in card.slots);
  return slots.some((slot) => card.slots[slot] === icon);
}

/** Bonus values printed on a card's `bonus` icon slots, in slot order. */
export function cardBonusValues(ctx: Ctx, id: CardId): number[] {
  const card = cardOf(ctx, id);
  const values: number[] = [];
  for (const slot of Object.keys(card.slots)) {
    if (card.slots[slot] !== "bonus") continue;
    const value = card.slotBonusOverrides?.[slot] ?? card.bonusValue;
    if (typeof value === "number") values.push(value);
  }
  return values;
}

/** Values of every visible `bonus` icon on a seat's board. */
export function visibleBonuses(ctx: Ctx, seat: Seat): number[] {
  const bonuses: number[] = [];
  for (const color of COLORS) {
    const { cards, splay } = boardPile(ctx, seat, color);
    for (let index = 0; index < cards.length; index++) {
      const card = cardOf(ctx, cards[index]!);
      const isTop = index === cards.length - 1;
      const slots = isTop
        ? Object.keys(card.slots)
        : (SPLAY_VISIBLE[splay] ?? []).filter((slot) => slot in card.slots);
      for (const slot of slots) {
        if (card.slots[slot] !== "bonus") continue;
        const value = card.slotBonusOverrides?.[slot] ?? card.bonusValue;
        if (typeof value === "number") bonuses.push(value);
      }
    }
  }
  return bonuses;
}

/** Total score contribution of visible bonus icons on a seat's board (max + count - 1). */
export function visibleBonusPoints(ctx: Ctx, seat: Seat): number {
  const bonuses = visibleBonuses(ctx, seat);
  return bonuses.length === 0 ? 0 : Math.max(...bonuses) + bonuses.length - 1;
}

/** Cards in `board(seat, color)` with a visible `echo` effect, bottom-to-top. */
export function visibleEchoCards(ctx: Ctx, seat: Seat, color: string): CardId[] {
  const { cards, splay } = boardPile(ctx, seat, color);
  const out: CardId[] = [];
  for (let index = 0; index < cards.length; index++) {
    const card = cardOf(ctx, cards[index]!);
    if (!card.effects.some((e) => e.kind === "echo")) continue;
    const isTop = index === cards.length - 1;
    const slots = isTop
      ? Object.keys(card.slots)
      : (SPLAY_VISIBLE[splay] ?? []).filter((slot) => slot in card.slots);
    if (isTop || slots.some((slot) => card.slots[slot] === "echo")) {
      out.push(card.id);
    }
  }
  return out;
}

function standardAchievementAgesOf(ctx: Ctx, seat: Seat, maxAge: number): number[] {
  const ages: number[] = [];
  for (let age = 0; age <= maxAge; age++) {
    const count = ctx.pile(Z.achievements(seat, age)).cards.length;
    for (let i = 0; i < count; i++) ages.push(age);
  }
  return ages;
}

function canSplayPile(ctx: Ctx, seat: Seat, color: string, direction: Splay): boolean {
  const { cards, splay } = boardPile(ctx, seat, color);
  if (direction === "none") return splay !== "none";
  return cards.length >= 2 && splay !== direction;
}

/**
 * The one capability object card code is written against across `base` and
 * expansion plugins. Every read is a copy, every change is a named kernel op,
 * every decision is `choose*`. A change that ends the game unwinds the effect,
 * so no call returns after the game is over.
 */
export interface CardCtx {
  /** The seat executing this effect. */
  readonly me: Seat;
  /** The seat that took the dogma action; inside a self/super-execution, its initiating seat. */
  readonly activator: Seat;
  /** The card whose effect is running. */
  readonly card: CardId;
  /** True when running inside a "replace 'may' with 'must'" self-execution. */
  readonly forceOptional: boolean;
  /** When set, decisions for `me` are routed to this seat instead. */
  readonly decisionSeat: Seat | null;
  /** True only in the root dogma scope of a promoted Forecast card (never inherited by child scopes). */
  readonly isForeseen: boolean;

  // -- Game reads ----------------------------------------------------------
  colors(): readonly string[];
  /** Core icon ids, in the catalog's canonical order. */
  coreIcons(): readonly string[];
  /** Loaded card sets in deterministic canonical order. */
  loadedSets(): string[];
  /** The highest deck age configured on `base`. */
  maxAge(): number;
  /** Seats still in the game, in seat order. */
  activePlayers(): Seat[];
  isEliminated(seat: Seat): boolean;
  /** Seats after `seat` in turn order, eliminated seats skipped. */
  opponents(seat: Seat): Seat[];
  /** Whether `seat` (defaults to `me`) is the active player during the playing phase. */
  isMyTurn(seat?: Seat): boolean;
  /** Ages with an available standard achievement, ascending. */
  availableAchievementAges(): number[];
  availableSpecials(): string[];
  junkedSpecials(): string[];

  // -- Extension-safe kernel escape hatches --------------------------------
  /** Whether a named op is registered in the loaded ruleset. */
  hasOp(name: string): boolean;
  /** Whether a named query is registered in the loaded ruleset. */
  hasQuery(id: string): boolean;
  /** Invokes a named op directly (for expansion-defined ops). */
  op<T = Json>(name: string, args?: unknown): T;
  /** Evaluates a named query directly (read-only). */
  query<T = Json>(id: string, input?: unknown): T;
  /** Reads any declared pile by `PileRef`. */
  pileOf(ref: PileRef): PileSnapshot;

  // -- Seat reads ----------------------------------------------------------
  hand(seat: Seat): CardId[];
  scorePile(seat: Seat): CardId[];
  /** One colour's board pile, bottom card first. */
  pile(seat: Seat, color: string): { cards: CardId[]; splay: Splay };
  topCards(seat: Seat): Array<{ color: string; card: CardId }>;
  topCard(seat: Seat, color: string): CardId | null;
  /** Visible icons of `icon` on the seat's board. */
  iconCount(seat: Seat, icon: string): number;
  /** Visible slots matching `icon` (including `hex` / expansion icons) in one board pile. */
  countVisibleSlotIcon(seat: Seat, color: string, icon: string): number;
  /** Whether `card` is on `seat`'s board and has `icon` in a slot visible under its pile's splay. */
  isCardSlotIconVisible(seat: Seat, card: CardId, icon: string): boolean;
  /** Values of every visible `bonus` icon on a seat's board. */
  visibleBonuses(seat: Seat): number[];
  /** Score contribution of visible `bonus` icons on a seat's board. */
  visibleBonusPoints(seat: Seat): number;
  /** Cards in one board pile with a visible `echo` effect, bottom-to-top. */
  visibleEchoCards(seat: Seat, color: string): CardId[];
  /** Number of visible cards in one colour pile (0 if empty, 1 if unsplayed, pile length if splayed). */
  visibleCardCount(seat: Seat, color: string): number;
  /** Colours whose pile shows at least one `icon`. */
  countColorsWithIcon(seat: Seat, icon: string): number;
  scoreTotal(seat: Seat): number;
  /** Value of the highest top card, 0 with an empty board. */
  highestTop(seat: Seat): number;
  /** Claimed achievements: ages of standard ones (ascending) and special ids. */
  achievements(seat: Seat): { standardAges: number[]; specials: string[] };
  achievementCount(seat: Seat): number;
  canSplay(seat: Seat, color: string, direction: Splay): boolean;

  // -- Card reads ----------------------------------------------------------
  value(card: CardId): number;
  /** Face-up printed value (`card.value`) or face-down deck age (`card.age`). */
  cardValue(card: CardId, faceUp: boolean): number;
  age(card: CardId): number;
  alphaRank(card: CardId): number;
  colorOf(card: CardId): string;
  setOf(card: CardId): string;
  /** Non-hex icon strings appearing in any slot of `card` (with multiplicity). */
  slotIcons(card: CardId): string[];
  featuredIcon(card: CardId): string | null;
  hasIcon(card: CardId, icon: string): boolean;
  hasDemand(card: CardId): boolean;
  hasEffects(card: CardId): boolean;
  /** Bonus values on `card`'s bonus icon slots, in slot order. */
  cardBonusValues(card: CardId): number[];
  /** Returns a printed numeric value shifted by any active `scope.valueDelta`. */
  printedValue(baseValue: number): number;

  // -- Decisions -----------------------------------------------------------
  /** Choose cards. Bounds are clamped to the number of cards. */
  chooseCards(spec: {
    seat?: Seat;
    prompt: string;
    cards: readonly CardId[];
    min: number;
    max: number;
    ordered?: boolean;
  }): CardId[];
  chooseOptions(spec: {
    seat?: Seat;
    prompt: string;
    options: ReadonlyArray<{ id: string; enabled?: boolean }>;
    min: number;
    max: number;
    ordered?: boolean;
  }): string[];

  // -- Draws (the lowest non-empty deck at or above `age`; null if cancelled) --
  draw(seat: Seat, age: number, options?: DrawOptions): CardId | null;
  /** Draws into the hand and shows the card to everyone. */
  drawAndReveal(seat: Seat, age: number, options?: { set?: string; exactAge?: boolean }): CardId | null;
  drawAndScore(seat: Seat, age: number, options?: { set?: string; exactAge?: boolean }): CardId | null;
  drawAndMeld(seat: Seat, age: number, options?: { set?: string; exactAge?: boolean }): CardId | null;
  drawAndTuck(seat: Seat, age: number, options?: { set?: string; exactAge?: boolean }): CardId | null;

  // -- Moves: false when the card is not where `from` says -----------------
  meld(seat: Seat, card: CardId, from?: Source, owner?: Seat): boolean;
  tuck(seat: Seat, card: CardId, from?: Source, owner?: Seat): boolean;
  /** `revealed` shows a hand or score card to everyone before scoring it. */
  score(seat: Seat, card: CardId, from?: Source, owner?: Seat, revealed?: boolean): boolean;
  /** Returns `owner`'s card to the bottom of its set's age deck. */
  returnCard(owner: Seat, card: CardId, from?: Source): boolean;
  /** Places `owner`'s card on top of its set's age deck. */
  placeOnTopOfDeck(owner: Seat, card: CardId, from?: Source): boolean;
  /** Moves `owner`'s card to the junk. */
  junk(owner: Seat, card: CardId, from?: Source): boolean;
  transfer(spec: {
    from: Seat;
    to: Seat;
    card: CardId;
    source: Source;
    dest: Dest;
    at?: "top" | "bottom";
  }): boolean;
  /** Transfers the top card of a colour; returns it, or null if none moved. */
  transferTopCard(from: Seat, to: Seat, color: string, dest: Dest): CardId | null;
  /** Swaps two sets of cards between two piles; false if nothing moved. */
  exchange(
    a: { seat: Seat; zone: ExchangeZone; cards: readonly CardId[] },
    b: { seat: Seat; zone: ExchangeZone; cards: readonly CardId[] },
  ): boolean;
  /** Shows a card to everyone (defaults to searching hand, score, or board of `seat`). */
  reveal(seat: Seat, card: CardId, from?: Source): void;
  /** Shows every card in a seat's hand/score or any explicit `PileRef`; returns revealed cards. */
  revealZone(seatOrPile: Seat | PileRef, zone?: "hand" | "score"): CardId[];
  splay(seat: Seat, color: string, direction: Splay): boolean;

  // -- Achievements, junk, and RNG -----------------------------------------
  /** Achieves a specific card from any zone (e.g. hand, safe, board, pool) into `seat`'s achievements. */
  achieveCard(seat: Seat, card: CardId, from?: Source, owner?: Seat): boolean;
  claimSpecial(seat: Seat, id: string): boolean;
  /** Junks every card in the deck(s) matching `age` (and optional `set`); returns how many cards. */
  junkDeck(age: number, set?: string, options?: { exactAge?: boolean }): number;
  /** Junks the available standard achievement of one age. */
  junkAchievement(age: number, options?: { exactAge?: boolean }): boolean;
  junkSpecial(id: string): boolean;
  /** Junks every available special achievement; returns how many. */
  junkAllSpecials(): number;
  /** Makes a junked special achievement available again. */
  restoreSpecial(id: string): boolean;
  /** Deterministic coin flip via the kernel CSPRNG. */
  flipCoin(): boolean;

  // -- Players and game end ------------------------------------------------
  /** Ends the game with `seat` winning ("card_effect"); false if the rules disallow it or the seat is out. */
  win(seat: Seat): boolean;
  /** Eliminates a seat; the game ends if at most one seat is left. */
  eliminate(seat: Seat): boolean;

  // -- Dogma control -------------------------------------------------------
  /**
   * Queues the card's non-demand effects for `seat` alone, to run once this
   * effect returns (several calls run last-queued first). Inside a
   * self-execution, the chain rule first draws an 11 into the seat's
   * achievements. False past the nesting limit or on zero-effect cards.
   */
  selfExecute(
    seat: Seat,
    card: CardId,
    options?: { forceOptional?: boolean; resumeAfter?: boolean; decisionSeat?: Seat },
  ): boolean;
  /**
   * Queues only the `nonDemandIndex`-th `non_demand` effect (0-based) of `card`
   * for `seat` alone, bypassing `dogmaBuildFrames` (so `echo`/`compel` frames
   * are not injected) while preserving `beforeExecuteEffect`, `chainAchieve`,
   * `selfExecuteMaxDepth`, and `resumeAfter`. False when out of range or past
   * the nesting limit.
   */
  selfExecuteEffect(
    seat: Seat,
    card: CardId,
    nonDemandIndex: number,
    options?: { forceOptional?: boolean; resumeAfter?: boolean; decisionSeat?: Seat },
  ): boolean;
  /**
   * Queues a full dogma execution (demands + sharing + non-demand effects via
   * `beforeSharingEligibility` and `dogmaBuildFrames`) of `card` for `seat`.
   * False past the nesting limit or on zero-effect cards.
   */
  superExecute(seat: Seat, card: CardId, options?: { resumeAfter?: boolean }): boolean;
  /**
   * Whether the immediately preceding child execution (`selfExecute`,
   * `selfExecuteEffect`, or `superExecute`) in this scope mutated game state.
   * Meaningful on the immediate `resumeAfter` re-entry; false otherwise.
   */
  lastSelfExecuteMutated(): boolean;
  /** Drops every effect still queued in this dogma action; no share bonus follows. */
  abortDogma(): void;
  markDemandTransferred(): void;
  demandTransferred(): boolean;
  markDemandReturned(): void;
  demandReturned(): boolean;
  /** Data kept across the effects of this dogma scope (a self/super-execution has its own). */
  scopeData<T extends Json = Json>(key: string): T | undefined;
  setScopeData(key: string, value: Json): void;
}

export type CardEffect = (c: CardCtx) => void;

export function makeCardCtx(ctx: Ctx, input: EffectInput): { c: CardCtx; output: () => EffectOutput } {
  const scope: ScopeState = {
    demandTransferred: input.scope.demandTransferred,
    demandReturned: input.scope.demandReturned,
    data: structuredClone(input.scope.data),
  };
  const requests: DogmaRequest[] = [];
  const prompt = (key: string) => `${input.card}.${key}`;
  const startEpoch = subGameStateOf(ctx).epoch;

  const checkEpoch = (): void => {
    if (subGameStateOf(ctx).epoch !== startEpoch) {
      throw new SubGameUnwindSentinel();
    }
  };

  const runOp = <T = Json>(name: string, args?: unknown): T => {
    checkEpoch();
    const res = ctx.op<T>(name, args);
    checkEpoch();
    return res;
  };

  let cachedBaseConfig: BaseRulesConfig | null = null;
  const baseConfig = (): BaseRulesConfig => {
    if (cachedBaseConfig === null) {
      cachedBaseConfig = ctx.query<BaseRulesConfig>("base.config", {});
    }
    return cachedBaseConfig;
  };

  let cachedLoadedSets: string[] | null = null;
  const loadedSets = (): string[] => {
    if (cachedLoadedSets === null) {
      const present = new Set<string>();
      for (const id of ctx.cardIds()) present.add(cardOf(ctx, id).set);
      const ordered: string[] = [];
      for (const s of CANONICAL_SET_ORDER) {
        if (present.delete(s)) ordered.push(s);
      }
      const extra = [...present].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      cachedLoadedSets = [...ordered, ...extra];
    }
    return [...cachedLoadedSets];
  };

  const valueDelta = input.scope.valueDelta ?? 0;
  const shiftAge = (age: number, exactAge?: boolean, purpose?: string): number => {
    if (valueDelta <= 0 || exactAge === true) return age;
    if (purpose === "action" || purpose === "share" || purpose === "chainAchieve") return age;
    return age + valueDelta;
  };

  const drawThen = (
    op: string,
    purpose: DrawPurpose,
    seat: Seat,
    age: number,
    options?: { set?: string; exactAge?: boolean },
    extra: Record<string, unknown> = {},
  ): CardId | null => {
    const card = runOp<CardId | null>("draw", {
      seat,
      age: shiftAge(age, options?.exactAge, purpose),
      purpose,
      ...(options?.set !== undefined ? { set: options.set } : {}),
    });
    if (card === null) return null;
    const ok = runOp<boolean>(op, { seat, card, ...extra });
    return ok ? card : null;
  };

  const c: CardCtx = {
    me: input.actor,
    activator: input.activator,
    card: input.card,
    forceOptional: Boolean(input.scope.forceOptional),
    decisionSeat: input.scope.decisionSeat ?? null,
    isForeseen: Boolean(input.scope.foreseen),

    colors: () => COLORS,
    coreIcons: () => CORE_ICONS,
    loadedSets,
    maxAge: () => baseConfig().ages.max,
    activePlayers: () => activeSeats(ctx),
    isEliminated: (seat) => isEliminated(ctx, seat),
    opponents: (seat) => opponentsInTurnOrder(ctx, seat),
    isMyTurn(seat = input.actor) {
      const turn = ctx.store<TurnState>("turn");
      return turn.phase === "playing" && ctx.seats()[turn.active] === seat;
    },
    availableAchievementAges() {
      const ages: number[] = [];
      const max = baseConfig().ages.max;
      for (let age = 1; age <= max; age++) {
        if (ctx.pile(Z.pool(age)).cards.length > 0) ages.push(age);
      }
      return ages;
    },
    availableSpecials: () => [...ctx.store<string[]>("specialPool")],
    junkedSpecials: () => [...ctx.store<string[]>("junkedSpecials")],

    hasOp: (name) => ctx.hasOp(name),
    hasQuery: (id) => ctx.hasQuery(id),
    op: <T = Json>(name: string, args?: unknown) => runOp<T>(name, args),
    query: <T = Json>(id: string, qInput?: unknown) => ctx.query<T>(id, qInput),
    pileOf: (ref) => ctx.pile(ref),

    hand: (seat) => ctx.query<CardId[]>("base.effectiveHand", { seat }),
    scorePile: (seat) => ctx.pile(Z.score(seat)).cards,
    pile: (seat, color) => boardPile(ctx, seat, color),
    topCards: (seat) => topCardsOf(ctx, seat),
    topCard: (seat, color) => topCardOf(ctx, seat, color),
    iconCount: (seat, icon) => ctx.query<number>("base.iconCount", { seat, icon }),
    countVisibleSlotIcon: (seat, color, icon) => countVisibleSlotIcon(ctx, seat, color, icon),
    isCardSlotIconVisible: (seat, card, icon) => isCardSlotIconVisible(ctx, seat, card, icon),
    visibleBonuses: (seat) => visibleBonuses(ctx, seat),
    visibleBonusPoints: (seat) => visibleBonusPoints(ctx, seat),
    visibleEchoCards: (seat, color) => visibleEchoCards(ctx, seat, color),
    visibleCardCount: (seat, color) => visibleCardCount(ctx, seat, color),
    countColorsWithIcon: (seat, icon) => COLORS.filter((color) => pileHasIcon(ctx, seat, color, icon)).length,
    scoreTotal: (seat) => ctx.query<number>("base.scoreTotal", { seat }),
    highestTop: (seat) => highestTopOf(ctx, seat),
    achievements: (seat) => ({
      standardAges: standardAchievementAgesOf(ctx, seat, baseConfig().ages.max),
      specials: [...ctx.store<string[]>("specials", seat)],
    }),
    achievementCount: (seat) => ctx.query<number>("base.achievementCount", { seat }),
    canSplay: (seat, color, direction) => canSplayPile(ctx, seat, color, direction),

    value: (card) => cardOf(ctx, card).value,
    cardValue: (card, faceUp) => {
      const data = cardOf(ctx, card);
      return faceUp ? data.value : data.age;
    },
    age: (card) => cardOf(ctx, card).age,
    alphaRank: (card) => cardOf(ctx, card).alphaRank,
    colorOf: (card) => cardOf(ctx, card).color,
    setOf: (card) => cardOf(ctx, card).set,
    slotIcons: (card) => Object.values(cardOf(ctx, card).slots).filter((ic): ic is string => ic !== null && ic !== "hex"),
    featuredIcon: (card) => cardOf(ctx, card).featuredIcon,
    hasIcon: (card, icon) => Object.values(cardOf(ctx, card).slots).includes(icon),
    hasDemand: (card) => cardOf(ctx, card).effects.some((e) => e.kind === "demand" || e.kind === "compel"),
    hasEffects: (card) => hasDogmaEffects(cardOf(ctx, card)),
    cardBonusValues: (card) => cardBonusValues(ctx, card),
    printedValue: (baseValue) => baseValue + valueDelta,

    chooseCards(spec) {
      checkEpoch();
      const max = Math.min(spec.max, spec.cards.length);
      const isMeChoice = spec.seat === undefined || spec.seat === c.me;
      const appliesForce = c.forceOptional && isMeChoice;
      const rawMin = appliesForce && spec.min === 0 && max > 0 ? 1 : spec.min;
      const min = Math.min(rawMin, max);
      const chooser = isMeChoice ? (c.decisionSeat ?? input.actor) : spec.seat!;
      return ctx.choose({
        seat: chooser,
        prompt: prompt(spec.prompt),
        options: spec.cards.map((id) => ({ id })),
        min,
        max,
        ordered: spec.ordered === true,
      });
    },
    chooseOptions(spec) {
      checkEpoch();
      const enabledCount = spec.options.filter((o) => o.enabled !== false).length;
      const isMeChoice = spec.seat === undefined || spec.seat === c.me;
      const appliesForce = c.forceOptional && isMeChoice;
      const rawMin = appliesForce && spec.min === 0 && spec.max > 0 && enabledCount > 0 ? 1 : spec.min;
      const chooser = isMeChoice ? (c.decisionSeat ?? input.actor) : spec.seat!;
      return ctx.choose({
        seat: chooser,
        prompt: prompt(spec.prompt),
        options: spec.options.map((o) => ({ id: o.id, enabled: o.enabled !== false })),
        min: rawMin,
        max: spec.max,
        ordered: spec.ordered === true,
      });
    },

    draw: (seat, age, options) =>
      runOp<CardId | null>("draw", {
        seat,
        age: shiftAge(age, options?.exactAge, options?.purpose),
        ...(options?.set !== undefined ? { set: options.set } : {}),
        ...(options?.purpose !== undefined ? { purpose: options.purpose } : {}),
        ...(options?.to !== undefined ? { to: options.to } : {}),
      }),
    drawAndReveal: (seat, age, options) => drawThen("reveal", "reveal", seat, age, options, { from: "hand" }),
    drawAndScore: (seat, age, options) => drawThen("score", "score", seat, age, options),
    drawAndMeld: (seat, age, options) => drawThen("meld", "meld", seat, age, options),
    drawAndTuck: (seat, age, options) => drawThen("tuck", "tuck", seat, age, options),

    meld: (seat, card, from = "hand", owner = seat) => runOp<boolean>("meld", { seat, card, from, owner }),
    tuck: (seat, card, from = "hand", owner = seat) => runOp<boolean>("tuck", { seat, card, from, owner }),
    score: (seat, card, from = "hand", owner = seat, revealed = false) =>
      runOp<boolean>("score", { seat, card, from, owner, revealed }),
    returnCard: (owner, card, from = "hand") => runOp<boolean>("return", { seat: owner, card, from }),
    placeOnTopOfDeck: (owner, card, from = "hand") => runOp<boolean>("placeOnTopOfDeck", { seat: owner, card, from }),
    junk: (owner, card, from = "hand") => runOp<boolean>("junk", { seat: owner, card, from }),
    transfer: (spec) => runOp<boolean>("transfer", spec),
    transferTopCard(from, to, color, dest) {
      const top = topCardOf(ctx, from, color);
      if (top === null) return null;
      return c.transfer({ from, to, card: top, source: "board_top", dest }) ? top : null;
    },
    exchange: (a, b) =>
      runOp<boolean>("exchange", {
        a: a.seat,
        zoneA: a.zone,
        cardsA: [...a.cards],
        b: b.seat,
        zoneB: b.zone,
        cardsB: [...b.cards],
      }),
    reveal(seat, card, from) {
      const resolved: Source | null =
        from !== undefined
          ? from
          : ctx.query<CardId[]>("base.effectiveHand", { seat }).includes(card)
            ? "hand"
            : ctx.pile(Z.score(seat)).cards.includes(card)
              ? "score"
              : boardPile(ctx, seat, cardOf(ctx, card).color).cards.includes(card)
                ? "board_any"
                : null;
      if (resolved !== null) runOp("reveal", { seat, card, from: resolved });
    },
    revealZone(seatOrPile, zone) {
      if (isPileRef(seatOrPile)) {
        return runOp<CardId[]>("revealZone", { pile: seatOrPile });
      }
      return runOp<CardId[]>("revealZone", { seat: seatOrPile, zone: zone ?? "hand" });
    },
    splay: (seat, color, direction) =>
      runOp<boolean>("splay", {
        seat,
        color,
        direction,
        ...(seat !== input.actor ? { actor: input.actor } : {}),
      }),

    achieveCard: (seat, card, from = "hand", owner = seat) =>
      runOp<boolean>("achieveCard", { seat, card, from, owner }),
    claimSpecial: (seat, id) => runOp<boolean>("claimSpecial", { seat, id }),
    junkDeck: (age, set, options) =>
      runOp<number>("junkDeck", {
        age: shiftAge(age, options?.exactAge),
        ...(set !== undefined ? { set } : {}),
      }),
    junkAchievement: (age, options) =>
      runOp<boolean>("junkAchievement", { age: shiftAge(age, options?.exactAge) }),
    junkSpecial: (id) => runOp<boolean>("junkSpecial", { id }),
    junkAllSpecials() {
      let count = 0;
      for (const id of [...ctx.store<string[]>("specialPool")]) if (c.junkSpecial(id)) count++;
      return count;
    },
    restoreSpecial: (id) => runOp<boolean>("restoreSpecial", { id }),
    flipCoin: () => runOp<boolean>("flipCoin", {}),

    win(seat) {
      if (!baseConfig().victory.cardEffectWins || isEliminated(ctx, seat)) return false;
      return runOp<boolean>("endGame", { winners: [seat], reason: "card_effect" });
    },
    eliminate: (seat) => runOp<boolean>("eliminate", { seat }),

    selfExecute(seat, card, options) {
      if (!hasDogmaEffects(cardOf(ctx, card))) return false;
      if (!isCardImplemented(ctx, card)) ctx.reject("UNIMPLEMENTED_CARD", { card });
      if (input.scope.depth >= baseConfig().dogma.selfExecuteMaxDepth) return false;
      if (input.scope.selfExecute) runOp("chainAchieve", { seat, age: CHAIN_ACHIEVEMENT_AGE });
      requests.push({
        type: "selfExecute",
        seat,
        card,
        ...(options?.forceOptional ? { forceOptional: true } : {}),
        ...(options?.resumeAfter ? { resumeAfter: true } : {}),
        ...(options?.decisionSeat !== undefined ? { decisionSeat: options.decisionSeat } : {}),
      });
      return true;
    },
    selfExecuteEffect(seat, card, nonDemandIndex, options) {
      if (!Number.isInteger(nonDemandIndex) || nonDemandIndex < 0) return false;
      const nonDemand = effectsOf(cardOf(ctx, card)).filter((e) => e.kind === "non_demand");
      const target = nonDemand[nonDemandIndex];
      if (!target) return false;
      if (!ctx.hasHandler(ctx.cardOwner(card), effectHandlerName(card, target.ordinal))) {
        ctx.reject("UNIMPLEMENTED_CARD", { card });
      }
      if (input.scope.depth >= baseConfig().dogma.selfExecuteMaxDepth) return false;
      if (input.scope.selfExecute) runOp("chainAchieve", { seat, age: CHAIN_ACHIEVEMENT_AGE });
      requests.push({
        type: "selfExecute",
        seat,
        card,
        nonDemandIndex,
        ...(options?.forceOptional ? { forceOptional: true } : {}),
        ...(options?.resumeAfter ? { resumeAfter: true } : {}),
        ...(options?.decisionSeat !== undefined ? { decisionSeat: options.decisionSeat } : {}),
      });
      return true;
    },
    superExecute(seat, card, options) {
      if (!hasDogmaEffects(cardOf(ctx, card))) return false;
      if (!isCardImplemented(ctx, card)) ctx.reject("UNIMPLEMENTED_CARD", { card });
      if (input.scope.depth >= baseConfig().dogma.selfExecuteMaxDepth) return false;
      requests.push({
        type: "superExecute",
        seat,
        card,
        ...(options?.resumeAfter ? { resumeAfter: true } : {}),
      });
      return true;
    },
    lastSelfExecuteMutated: () => Boolean(input.scope.lastChildMutated),
    abortDogma() {
      requests.push({ type: "abort" });
    },
    markDemandTransferred() {
      scope.demandTransferred = true;
    },
    demandTransferred: () => scope.demandTransferred,
    markDemandReturned() {
      scope.demandReturned = true;
    },
    demandReturned: () => scope.demandReturned,
    scopeData: <T extends Json = Json>(key: string) =>
      key in scope.data ? (structuredClone(scope.data[key]) as T) : undefined,
    setScopeData(key, value) {
      scope.data[key] = structuredClone(value);
    },
  };
  return { c, output: () => ({ scope, requests }) };
}

/** Wraps linear card code as a named kernel handler: JSON in, JSON out. */
export function effectHandler(effect: CardEffect) {
  return (ctx: Ctx, input: EffectInput): EffectOutput => {
    const { c, output } = makeCardCtx(ctx, input);
    try {
      effect(c);
    } catch (err) {
      if (err instanceof SubGameUnwindSentinel) {
        return { scope: output().scope, requests: [] };
      }
      throw err;
    }
    return output();
  };
}
