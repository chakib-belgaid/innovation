import type { CardId, Seat } from "@innovation/engine";
import type { CardCtx } from "./cardctx.js";
import type { Source, Splay } from "./types.js";

/**
 * Shared pure `CardCtx` helpers reusable across `base` and expansion plugins.
 * Every choice uses deterministic key-only prompt/option IDs.
 */

/** The cards of the highest (or lowest) value among `cards`, in their order. */
export function extremeCards(
  c: CardCtx,
  cards: readonly CardId[],
  mode: "highest" | "lowest",
  faceUp = true,
): CardId[] {
  if (cards.length === 0) return [];
  const values = cards.map((id) => c.cardValue(id, faceUp));
  const extreme = mode === "highest" ? Math.max(...values) : Math.min(...values);
  return cards.filter((id) => c.cardValue(id, faceUp) === extreme);
}

/**
 * Splits `cards` when taking the `count` highest (or lowest): cards strictly
 * inside the threshold are `guaranteed`; when the boundary value has more cards
 * than slots left, `tied` holds that value's cards and `needFromTied` how many
 * of them to take.
 */
export function selectTopNByValue(
  c: CardCtx,
  cards: readonly CardId[],
  count: number,
  mode: "highest" | "lowest",
  faceUp = true,
): { guaranteed: CardId[]; tied: CardId[]; needFromTied: number } {
  if (count <= 0 || cards.length === 0) return { guaranteed: [], tied: [], needFromTied: 0 };
  if (cards.length <= count) return { guaranteed: [...cards], tied: [], needFromTied: 0 };
  const values = [...new Set(cards.map((id) => c.cardValue(id, faceUp)))].sort((a, b) =>
    mode === "highest" ? b - a : a - b,
  );
  const guaranteed: CardId[] = [];
  let remaining = count;
  for (const v of values) {
    const tier = cards.filter((id) => c.cardValue(id, faceUp) === v);
    if (tier.length > remaining) return { guaranteed, tied: tier, needFromTied: remaining };
    guaranteed.push(...tier);
    remaining -= tier.length;
    if (remaining === 0) break;
  }
  return { guaranteed, tied: [], needFromTied: 0 };
}

/** Distinct values among `cards`, ascending. */
export function distinctValues(c: CardCtx, cards: readonly CardId[], faceUp = true): number[] {
  return [...new Set(cards.map((id) => c.cardValue(id, faceUp)))].sort((a, b) => a - b);
}

/** The only entry with the highest (or lowest) value, or null on a tie or no entries. */
export function uniqueLeader(entries: ReadonlyArray<{ id: Seat; value: number }>, mode: "max" | "min"): Seat | null {
  if (entries.length === 0) return null;
  const values = entries.map((e) => e.value);
  const best = mode === "max" ? Math.max(...values) : Math.min(...values);
  const leaders = entries.filter((e) => e.value === best);
  return leaders.length === 1 ? leaders[0]!.id : null;
}

/** Draws `count` cards of `age`, one at a time. */
export function drawMany(c: CardCtx, seat: Seat, age: number, count: number): CardId[] {
  const drawn: CardId[] = [];
  for (let i = 0; i < count; i++) {
    const card = c.draw(seat, age);
    if (card !== null) drawn.push(card);
  }
  return drawn;
}

export function drawAndScoreMany(c: CardCtx, seat: Seat, age: number, count: number): CardId[] {
  const drawn: CardId[] = [];
  for (let i = 0; i < count; i++) {
    const card = c.drawAndScore(seat, age);
    if (card !== null) drawn.push(card);
  }
  return drawn;
}

export function drawAndTuckMany(c: CardCtx, seat: Seat, age: number, count: number): CardId[] {
  const drawn: CardId[] = [];
  for (let i = 0; i < count; i++) {
    const card = c.drawAndTuck(seat, age);
    if (card !== null) drawn.push(card);
  }
  return drawn;
}

export function drawAndMeldMany(c: CardCtx, seat: Seat, age: number, count: number): CardId[] {
  const drawn: CardId[] = [];
  for (let i = 0; i < count; i++) {
    const card = c.drawAndMeld(seat, age);
    if (card !== null) drawn.push(card);
  }
  return drawn;
}

/**
 * Optionally splay one of `colors` (every colour for "any") in `direction`.
 * Every listed colour is an option, disabled when it cannot be splayed that way
 * (or, with `requiredCurrentSplay`, is not splayed that way now); no decision
 * when none is enabled. Returns the colour splayed, or null.
 */
export function maybeSplay(
  c: CardCtx,
  colors: readonly string[] | "any",
  direction: Splay,
  options: { requiredCurrentSplay?: Splay; prompt?: string } = {},
): string | null {
  const listed = colors === "any" ? c.colors() : colors;
  const choices = listed.map((color) => ({
    id: color,
    enabled:
      (options.requiredCurrentSplay === undefined || c.pile(c.me, color).splay === options.requiredCurrentSplay) &&
      c.canSplay(c.me, color, direction),
  }));
  if (!choices.some((o) => o.enabled)) return null;
  const [picked] = c.chooseOptions({
    prompt: options.prompt ?? `splay_${direction}`,
    options: choices,
    min: 0,
    max: 1,
  });
  if (picked === undefined) return null;
  return c.splay(c.me, picked, direction) ? picked : null;
}

/**
 * Junk an available standard achievement of one of `ages`. A mandatory junk
 * with a single candidate needs no decision. Returns the age junked, or null.
 */
export function junkAchievementInAges(c: CardCtx, ages: readonly number[], optional: boolean): number | null {
  const available = c.availableAchievementAges().filter((a) => ages.includes(a));
  if (available.length === 0) return null;
  let age: number | undefined;
  if (!optional && available.length === 1) {
    age = available[0];
  } else {
    const [picked] = c.chooseOptions({
      prompt: `junk_achievement_${ages.join("_")}`,
      options: available.map((a) => ({ id: String(a) })),
      min: optional ? 0 : 1,
      max: 1,
    });
    age = picked === undefined ? undefined : Number(picked);
  }
  if (age === undefined) return null;
  return c.junkAchievement(age) ? age : null;
}

/** A seat's hand, score pile and board cards (colour order, each pile bottom first). */
export function allNonAchievementCards(c: CardCtx, seat: Seat): { hand: CardId[]; score: CardId[]; board: CardId[] } {
  return {
    hand: c.hand(seat),
    score: c.scorePile(seat),
    board: c.colors().flatMap((color) => c.pile(seat, color).cards),
  };
}

/** One option per value from `min` to `max`, ids "0", "1", ... */
export function valueOptions(min: number, max: number): Array<{ id: string }> {
  const out: Array<{ id: string }> = [];
  for (let v = min; v <= max; v++) out.push({ id: String(v) });
  return out;
}

/** Binary yes/no confirmation choice (auto-yes when `forceOptional` is active). */
export function confirm(c: CardCtx, prompt: string, seat?: Seat): boolean {
  if (c.forceOptional && (seat === undefined || seat === c.me)) return true;
  const [picked] = c.chooseOptions({
    seat,
    prompt,
    options: [{ id: "yes" }, { id: "no" }],
    min: 1,
    max: 1,
  });
  return picked === "yes";
}

/**
 * Chooses one colour from `colors`. Mandatory single-candidate choices resolve
 * without prompting; empty lists return `null`.
 */
export function chooseColor(
  c: CardCtx,
  colors: readonly string[],
  options: { seat?: Seat; prompt?: string; optional?: boolean } = {},
): string | null {
  if (colors.length === 0) return null;
  if (!options.optional && colors.length === 1) return colors[0]!;
  const [picked] = c.chooseOptions({
    seat: options.seat,
    prompt: options.prompt ?? "choose_color",
    options: colors.map((color) => ({ id: color })),
    min: options.optional ? 0 : 1,
    max: 1,
  });
  return picked ?? null;
}

/**
 * Chooses one numeric value from `values` (deduplicated ascending). Mandatory
 * single-candidate choices resolve without prompting; empty lists return `null`.
 */
export function chooseCardValue(
  c: CardCtx,
  values: readonly number[],
  options: { seat?: Seat; prompt?: string; optional?: boolean } = {},
): number | null {
  const unique = [...new Set(values)].sort((a, b) => a - b);
  if (unique.length === 0) return null;
  if (!options.optional && unique.length === 1) return unique[0]!;
  const [picked] = c.chooseOptions({
    seat: options.seat,
    prompt: options.prompt ?? "choose_value",
    options: unique.map((v) => ({ id: String(v) })),
    min: options.optional ? 0 : 1,
    max: 1,
  });
  return picked === undefined ? null : Number(picked);
}

/**
 * Returns every card in `cards` belonging to `owner` (from `from`), prompting
 * for return order only when two or more cards share the same age/set bucket
 * (or whenever multiple cards are returned). Returns the cards actually moved.
 */
export function returnAllInChosenOrder(
  c: CardCtx,
  owner: Seat,
  cards: readonly CardId[],
  from: Source = "hand",
  options: { seat?: Seat; prompt?: string } = {},
): CardId[] {
  if (cards.length === 0) return [];
  const ordered =
    cards.length <= 1
      ? [...cards]
      : c.chooseCards({
          seat: options.seat ?? owner,
          prompt: options.prompt ?? "return_order",
          cards,
          min: cards.length,
          max: cards.length,
          ordered: true,
        });
  const moved: CardId[] = [];
  for (const id of ordered) {
    if (c.returnCard(owner, id, from)) moved.push(id);
  }
  return moved;
}
