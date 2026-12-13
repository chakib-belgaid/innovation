import type { Ctx, NativePluginBundle, OpCtx } from "../src/index.ts";

/**
 * A tiny game used only to test the kernel: a shared hidden pool, a private
 * hand per seat and a public table per seat. "deal" draws cards into a hand,
 * then the seat picks one to play and the next seat picks whether to copy.
 */

const pool = { zone: "pool" };
const hand = (seat: string) => ({ zone: "hand", seat });
const table = (seat: string, key = "main") => ({ zone: "table", seat, key });

export interface ToyOptions {
  /** Called inside the "play" op; lets tests inject a fault there. */
  onPlay?: (card: string) => void;
}

export function toyPlugin(options: ToyOptions = {}): NativePluginBundle {
  return {
    manifest: {
      id: "toy",
      version: "0.1.0",
      engineApi: "^0.1",
      zones: [
        { id: "pool", owner: "shared", keyed: false, cards: "none", count: "all" },
        { id: "hand", owner: "seat", keyed: false, cards: "owner", count: "all" },
        {
          id: "table",
          owner: "seat",
          keyed: true,
          cards: "all",
          count: "all",
          attrs: { flag: { initial: "down", visibility: "all" } },
        },
        { id: "vault", owner: "seat", keyed: false, cards: "none", count: "none" },
      ],
      store: [
        { id: "round", scope: "shared", visibility: "all", initial: 0 },
        { id: "secret", scope: "seat", visibility: "owner", initial: null },
      ],
      ops: [
        { id: "fill", handler: "opFill" },
        { id: "draw", handler: "opDraw" },
        { id: "play", handler: "opPlay" },
        { id: "flag", handler: "opFlag" },
        { id: "note", handler: "opNote" },
      ],
      actions: [
        { id: "deal", handler: "actDeal" },
        { id: "noop", handler: "actNoop", validate: "validateNoop" },
      ],
      setup: "setup",
      legal: "legal",
    },
    cards: Array.from({ length: 12 }, (_, i) => ({ id: `c${i + 1}`, rank: i + 1 })),
    config: { dealSize: 2 },
    configSchema: {
      type: "object",
      additionalProperties: false,
      required: ["dealSize"],
      properties: { dealSize: { type: "integer", minimum: 1, maximum: 6 } },
    },
    handlers: {
      setup(ctx: Ctx) {
        ctx.op("fill");
      },
      opFill(ctx: OpCtx) {
        for (const id of ctx.cardIds()) ctx.spawn(id, pool);
        ctx.shuffle(pool);
      },
      opDraw(ctx: OpCtx, args: { seat: string }) {
        const cards = ctx.pile(pool).cards;
        const top = cards[cards.length - 1];
        if (top === undefined) ctx.finish([], "pool_empty");
        ctx.move(top!, pool, hand(args.seat));
        return top!;
      },
      opPlay(ctx: OpCtx, args: { seat: string; card: string }) {
        options.onPlay?.(args.card);
        ctx.move(args.card, hand(args.seat), table(args.seat));
        return true;
      },
      opFlag(ctx: OpCtx, args: { seat: string; value: string }) {
        ctx.setAttr(table(args.seat), "flag", args.value);
      },
      opNote(ctx: OpCtx, args: { seat: string; value: string }) {
        ctx.setStore("secret", args.value, args.seat);
      },
      actDeal(ctx: Ctx, action: { seat: string }) {
        const { dealSize } = ctx.config<{ dealSize: number }>();
        const drawn: string[] = [];
        for (let i = 0; i < dealSize; i++) drawn.push(ctx.op<string>("draw", { seat: action.seat }));
        const [pick] = ctx.choose({
          seat: action.seat,
          prompt: "toy.play",
          options: drawn.map((id) => ({ id })),
          min: 1,
          max: 1,
        });
        ctx.op("play", { seat: action.seat, card: pick });
        const next = ctx.seats().find((s) => s !== action.seat)!;
        const [flag] = ctx.choose({
          seat: next,
          prompt: "toy.flag",
          options: [{ id: "up" }, { id: "down", enabled: false }],
          min: 0,
          max: 1,
        });
        if (flag) ctx.op("flag", { seat: action.seat, value: flag });
        ctx.op("note", { seat: action.seat, value: pick });
      },
      // Internal test driver, intentionally absent from the deal menu.
      validateNoop() {},
      actNoop() {},
      legal(ctx: Ctx, input: { seat: string }) {
        return [{ type: "deal", seat: input.seat }];
      },
    },
  };
}
