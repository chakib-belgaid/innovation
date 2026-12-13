import { describe, expect, test } from "bun:test";
import {
  answer,
  hashData,
  KernelError,
  loadRuleset,
  matchLegal,
  matchView,
  redactEvent,
  reopen,
  startMatch,
  submit,
  validateAction,
  type Ctx,
  type Json,
  type KEvent,
  type MatchRecord,
  type NativePluginBundle,
  type OpCtx,
  type PluginBundle,
} from "../src/index.ts";

const SEATS = ["ann", "ben"];

function corePlugin(extra: Partial<NativePluginBundle> = {}): NativePluginBundle {
  return {
    manifest: {
      id: "core",
      version: "0.1.0",
      engineApi: "^0.1",
      zones: [
        { id: "deck", owner: "shared", keyed: false, cards: "none", count: "all" },
        { id: "hand", owner: "seat", keyed: false, cards: "owner", count: "all" },
        {
          id: "board",
          owner: "seat",
          keyed: false,
          cards: "all",
          count: "all",
          attrs: {
            face: { initial: "up", visibility: "all" },
            secretTag: { initial: null, visibility: "owner" },
          },
        },
        { id: "hidden", owner: "seat", keyed: false, cards: "none", count: "none" },
      ],
      store: [
        { id: "trace", scope: "shared", visibility: "all", initial: [] },
        { id: "secret", scope: "seat", visibility: "owner", initial: null },
        { id: "internal", scope: "shared", visibility: "none", initial: 0 },
      ],
      ops: [
        { id: "spawnDeck", handler: "opSpawnDeck" },
        { id: "draw", handler: "opDraw" },
        { id: "record", handler: "opRecord" },
        { id: "setSecret", handler: "opSetSecret" },
        { id: "setInternal", handler: "opSetInternal" },
        { id: "setTag", handler: "opSetTag" },
        { id: "moveHidden", handler: "opMoveHidden" },
        { id: "shuffleZone", handler: "opShuffleZone" },
        { id: "revealCard", handler: "opRevealCard" },
      ],
      actions: [
        { id: "draw", handler: "actDraw", validate: "validateDriver" },
        { id: "eval", handler: "actEval", validate: "validateDriver" },
        { id: "hooks", handler: "actHooks", validate: "validateDriver" },
        { id: "secretOps", handler: "actSecretOps", validate: "validateDriver" },
      ],
      setup: "setup",
      legal: "legal",
      slots: [{ id: "core.calc", handler: "slotCalc" }, { id: "core.inline" }],
      queries: [{ id: "core.power", handler: "qPower" }],
      ...extra.manifest,
    },
    cards: extra.cards ?? [
      { id: "C1", value: 1 },
      { id: "C2", value: 2 },
      { id: "C3", value: 3 },
      { id: "C4", value: 4 },
    ],
    handlers: {
      setup(ctx: Ctx) {
        ctx.op("spawnDeck");
      },
      opSpawnDeck(ctx: OpCtx) {
        for (const id of ["C1", "C2", "C3"]) ctx.spawn(id, { zone: "deck" });
        ctx.spawn("C4", { zone: "hidden", seat: "ben" });
      },
      opDraw(ctx: OpCtx, args: { seat: string; count?: number }) {
        const count = args.count ?? 1;
        const drawn: string[] = [];
        for (let i = 0; i < count; i++) {
          const cards = ctx.pile({ zone: "deck" }).cards;
          const top = cards[cards.length - 1];
          if (!top) break;
          ctx.move(top, { zone: "deck" }, { zone: "hand", seat: args.seat });
          drawn.push(top);
        }
        return drawn;
      },
      opRecord(ctx: OpCtx, args: { tag: string }) {
        const prev = ctx.store<string[]>("trace");
        ctx.setStore("trace", [...prev, args.tag]);
      },
      opSetSecret(ctx: OpCtx, args: { seat: string; val: Json }) {
        ctx.setStore("secret", args.val, args.seat);
      },
      opSetInternal(ctx: OpCtx, args: { val: number }) {
        ctx.setStore("internal", args.val);
      },
      opSetTag(ctx: OpCtx, args: { seat: string; name: string; val: Json }) {
        ctx.setAttr({ zone: "board", seat: args.seat }, args.name, args.val);
      },
      opMoveHidden(ctx: OpCtx, args: { seat: string; card: string }) {
        ctx.move(args.card, { zone: "hidden", seat: args.seat }, { zone: "hidden", seat: args.seat }, "bottom");
      },
      opShuffleZone(ctx: OpCtx, args: { zone: string; seat?: string }) {
        ctx.shuffle(args.seat ? { zone: args.zone, seat: args.seat } : { zone: args.zone });
      },
      opRevealCard(ctx: OpCtx, args: { card: string; seat: string; audience?: "all" | string[] }) {
        if (args.audience === undefined) {
          ctx.reveal(args.card, { zone: "hand", seat: args.seat });
        } else {
          ctx.reveal(args.card, { zone: "hand", seat: args.seat }, args.audience);
        }
      },
      // Parameterized test drivers accept inputs beyond the draw menu.
      validateDriver() {},
      actDraw(ctx: Ctx, action: { seat: string; count?: number }) {
        ctx.op("record", { tag: `actDraw:${action.count ?? 1}` });
        return ctx.op("draw", { seat: action.seat, count: action.count ?? 1 });
      },
      actEval(ctx: Ctx, action: { seat: string; op?: string; cardId?: string; slotId?: string }) {
        if (action.cardId) {
          ctx.op("record", { tag: `owner:${ctx.cardOwner(action.cardId)}` });
          return;
        }
        if (action.slotId) {
          const val = ctx.slot<Json>(action.slotId, { seat: action.seat, base: 10 });
          ctx.op("record", { tag: `slot:${JSON.stringify(val)}` });
          return;
        }
        const power = ctx.query<number>("core.power", { seat: action.seat, base: 10 });
        ctx.op("record", { tag: `power:${power}` });
      },
      actHooks(ctx: Ctx, action: { seat: string; point: string; initial?: Json }) {
        if (action.initial !== undefined) {
          const reduced = ctx.reduceHook<Json>(action.point, { seat: action.seat }, action.initial);
          ctx.op("record", { tag: `reduced:${JSON.stringify(reduced)}` });
        } else {
          const out = ctx.hook(action.point, { seat: action.seat });
          ctx.op("record", { tag: `hook:${out.length > 0 ? out.join(".") : "empty"}` });
        }
      },
      actSecretOps(ctx: Ctx, action: { seat: string }) {
        ctx.op("setSecret", { seat: "ben", val: "top_secret" });
        ctx.op("setInternal", { val: 42 });
        ctx.op("setTag", { seat: "ben", name: "secretTag", val: "ben_only" });
        ctx.op("moveHidden", { seat: "ben", card: "C4" });
        ctx.op("shuffleZone", { zone: "hidden", seat: "ben" });
        ctx.op("shuffleZone", { zone: "deck" });
        ctx.op("draw", { seat: "ben", count: 1 });
        const drawn = ctx.pile({ zone: "hand", seat: "ben" }).cards[0]!;
        ctx.op("revealCard", { card: drawn, seat: "ben", audience: [action.seat] });
      },
      legal(ctx: Ctx, input: { seat: string }) {
        return [{ type: "draw", seat: input.seat }];
      },
      slotCalc(_ctx: Ctx, input: { base: number }) {
        return input.base;
      },
      qPower(_ctx: Ctx, input: { base: number }) {
        return input.base;
      },
      ...extra.handlers,
    },
    ...(extra.codeHash !== undefined ? { codeHash: extra.codeHash } : {}),
  };
}

function thrown(fn: () => unknown): KernelError {
  try {
    fn();
  } catch (err) {
    if (err instanceof KernelError) return err;
    throw err;
  }
  throw new Error("expected KernelError");
}

describe("Phase 2 kernel contracts: additive legal & legalFilter", () => {
  test("multiple plugins contribute legal actions in load order and legalFilter gates them in conflicts.order", () => {
    const extA: PluginBundle = {
      manifest: {
        id: "extA",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        legal: "legal",
        hooks: [{ id: "extA.filter", point: "legalFilter", handler: "filter" }],
      },
      handlers: {
        legal(_ctx: Ctx, input: { seat: string }) {
          return [{ type: "extraA", seat: input.seat }];
        },
        filter(_ctx: Ctx, input: { actions: Array<{ type: string }> }) {
          return { actions: [...input.actions, { type: "tagA" }] };
        },
      },
    };
    const extB: PluginBundle = {
      manifest: {
        id: "extB",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        legal: "legal",
        hooks: [{ id: "extB.filter", point: "legalFilter", handler: "filter" }],
      },
      handlers: {
        legal(_ctx: Ctx, input: { seat: string }) {
          return [{ type: "extraB", seat: input.seat }];
        },
        filter(_ctx: Ctx, input: { actions: Array<{ type: string }> }) {
          return { actions: input.actions.filter((a) => a.type !== "draw").concat({ type: "tagB" }) };
        },
      },
    };

    const rsDefault = loadRuleset([corePlugin(), extA, extB]);
    const { match } = startMatch(rsDefault, { matchId: "m1", seats: SEATS, seed: 1 });
    expect(matchLegal(rsDefault, match, "ann")).toEqual([
      { type: "extraA", seat: "ann" },
      { type: "extraB", seat: "ann" },
      { type: "tagA" },
      { type: "tagB" },
    ]);

    const rsReversed = loadRuleset([corePlugin(), extA, extB], {
      match: { conflicts: { order: { legalFilter: ["extB.filter", "extA.filter"] } } },
    });
    expect(rsReversed.hash).not.toBe(rsDefault.hash);
    const { match: match2 } = startMatch(rsReversed, { matchId: "m2", seats: SEATS, seed: 1 });
    expect(matchLegal(rsReversed, match2, "ann")).toEqual([
      { type: "extraA", seat: "ann" },
      { type: "extraB", seat: "ann" },
      { type: "tagB" },
      { type: "tagA" },
    ]);
  });

  test("legalFilter is read-only and rejects malformed outputs", () => {
    const mutating: PluginBundle = {
      manifest: {
        id: "bad",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        hooks: [{ id: "bad.filter", point: "legalFilter", handler: "filter" }],
      },
      handlers: {
        filter(ctx: Ctx) {
          ctx.op("record", { tag: "nope" });
          return { actions: [] };
        },
      },
    };
    const rs1 = loadRuleset([corePlugin(), mutating]);
    const { match: m1 } = startMatch(rs1, { matchId: "m1", seats: SEATS, seed: 1 });
    expect(thrown(() => matchLegal(rs1, m1, "ann")).code).toBe("OP_NOT_ALLOWED");

    const malformed: PluginBundle = {
      manifest: {
        id: "bad2",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        hooks: [{ id: "bad2.filter", point: "legalFilter", handler: "filter" }],
      },
      handlers: {
        filter() {
          return "not_an_object";
        },
      },
    };
    const rs2 = loadRuleset([corePlugin(), malformed]);
    const { match: m2 } = startMatch(rs2, { matchId: "m2", seats: SEATS, seed: 1 });
    expect(thrown(() => matchLegal(rs2, m2, "ann")).code).toBe("INVALID_ARGUMENT");
  });
});

describe("Phase 2 kernel contracts: op & action interceptors", () => {
  test("op interceptors run instead → before → apply → after, respect conflicts.order, and support modify/replace/cancel", () => {
    const extA: PluginBundle = {
      manifest: {
        id: "extA",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        interceptors: [
          { id: "extA.instead", op: "draw", stage: "instead", handler: "intInstead" },
          { id: "extA.before", op: "draw", stage: "before", handler: "intBefore" },
          { id: "extA.after", op: "draw", stage: "after", handler: "intAfter" },
        ],
      },
      handlers: {
        intInstead(ctx: Ctx, input: { args: { seat: string; count: number } }) {
          ctx.op("record", { tag: `A.instead:${input.args.count}` });
          if (input.args.count === 99) return { action: "cancel", result: [] };
          if (input.args.count === 88) {
            ctx.op("record", { tag: "A.replaced" });
            return { action: "replace", result: ["REPLACED"] };
          }
          return { action: "modify", args: { ...input.args, count: input.args.count + 1 } };
        },
        intBefore(ctx: Ctx, input: { args: { count: number } }) {
          ctx.op("record", { tag: `A.before:${input.args.count}` });
        },
        intAfter(ctx: Ctx, input: { result: string[] }) {
          ctx.op("record", { tag: `A.after:${input.result.length}` });
        },
      },
    };
    const extB: PluginBundle = {
      manifest: {
        id: "extB",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        interceptors: [
          { id: "extB.instead", op: "draw", stage: "instead", handler: "intInstead" },
          { id: "extB.after", op: "draw", stage: "after", handler: "intAfter" },
        ],
      },
      handlers: {
        intInstead(ctx: Ctx, input: { args: { seat: string; count: number } }) {
          ctx.op("record", { tag: `B.instead:${input.args.count}` });
          return { action: "pass" };
        },
        intAfter(ctx: Ctx) {
          ctx.op("record", { tag: "B.after" });
        },
      },
    };

    const rs = loadRuleset([corePlugin(), extA, extB], {
      match: { conflicts: { order: { "op:draw:instead": ["extB.instead", "extA.instead"] } } },
    });
    const { match } = startMatch(rs, { matchId: "m1", seats: SEATS, seed: 1 });

    // 1. B runs first (pass on count=1), A runs second (modify count=1 -> 2), then before, apply (draws 2), after A, after B.
    let step = submit(rs, match, { type: "draw", seat: "ann", count: 1 });
    expect(step.outcome.status).toBe("committed");
    expect(step.match.committed.store.trace).toEqual([
      "actDraw:1",
      "B.instead:1",
      "A.instead:1",
      "A.before:2",
      "A.after:2",
      "B.after",
    ]);
    expect(step.match.committed.piles["hand|ann|"]!.cards).toHaveLength(2);

    // 2. cancel short-circuits before, apply, and after.
    const { match: matchCancel } = startMatch(rs, { matchId: "m2", seats: SEATS, seed: 1 });
    step = submit(rs, matchCancel, { type: "draw", seat: "ann", count: 99 });
    expect(step.outcome.status).toBe("committed");
    expect(step.match.committed.store.trace).toEqual(["actDraw:99", "B.instead:99", "A.instead:99"]);
    expect(step.match.committed.piles["hand|ann|"]).toBeUndefined();

    // 3. replace short-circuits before, apply, and after.
    const { match: matchReplace } = startMatch(rs, { matchId: "m3", seats: SEATS, seed: 1 });
    step = submit(rs, matchReplace, { type: "draw", seat: "ann", count: 88 });
    expect(step.outcome.status).toBe("committed");
    expect(step.match.committed.store.trace).toEqual(["actDraw:88", "B.instead:88", "A.instead:88", "A.replaced"]);
  });

  test("interceptors support mid-chain ctx.choose(), fault atomicity, and depth budget on re-entrancy", () => {
    const ext: PluginBundle = {
      manifest: {
        id: "ext",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        interceptors: [
          { id: "ext.beforeChoice", op: "draw", stage: "before", handler: "beforeChoice" },
          { id: "ext.afterFault", op: "draw", stage: "after", handler: "afterFault" },
        ],
      },
      handlers: {
        beforeChoice(ctx: Ctx, input: { args: { seat: string; mode?: string } }) {
          const [pick] = ctx.choose({
            seat: input.args.seat,
            prompt: "ext.pick",
            options: [{ id: "ok" }, { id: "boom" }],
            min: 1,
            max: 1,
          });
          ctx.op("record", { tag: `picked:${pick}` });
        },
        afterFault(ctx: Ctx) {
          const trace = ctx.store<string[]>("trace");
          if (trace.includes("picked:boom")) throw new Error("secret crash text");
        },
      },
    };
    const rs = loadRuleset([corePlugin(), ext]);
    const { match } = startMatch(rs, { matchId: "m1", seats: SEATS, seed: 1 });
    const beforeHash = hashData(match.committed);

    const step1 = submit(rs, match, { type: "draw", seat: "ann" });
    expect(step1.outcome.status).toBe("pending");

    // Choosing "boom" causes after-interceptor to throw -> whole chain voids, committed state untouched!
    const voidStep = answer(rs, step1.match, "ann", ["boom"]);
    expect(voidStep.outcome.status).toBe("voided");
    expect(hashData(voidStep.match.committed)).toBe(beforeHash);

    // Choosing "ok" commits cleanly.
    const okStep = answer(rs, step1.match, "ann", ["ok"]);
    expect(okStep.outcome.status).toBe("committed");
    expect(okStep.match.committed.store.trace).toEqual(["actDraw:1", "picked:ok"]);

    // Re-entrancy counts against budgets.depth.
    const reentrant: PluginBundle = {
      manifest: {
        id: "loop",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        interceptors: [{ id: "loop.draw", op: "draw", stage: "before", handler: "loopDraw" }],
      },
      handlers: {
        loopDraw(ctx: Ctx, input: { args: { seat: string } }) {
          ctx.op("draw", { seat: input.args.seat, count: 1 });
        },
      },
    };
    const rsLoop = loadRuleset([corePlugin(), reentrant]);
    const { match: mLoop } = startMatch(rsLoop, { matchId: "mLoop", seats: SEATS, seed: 1 });
    const loopStep = submit(rsLoop, mLoop, { type: "draw", seat: "ann" }, { budgets: { depth: 8 } });
    expect(loopStep.outcome.status).toBe("voided");
    if (loopStep.outcome.status === "voided") {
      expect(loopStep.outcome.error.code).toBe("BUDGET_EXCEEDED");
      expect(loopStep.outcome.error.params).toEqual({ budget: "depth" });
    }
  });

  test("invalid instead return value fails with INVALID_INTERCEPTOR_RESULT", () => {
    const bad: PluginBundle = {
      manifest: {
        id: "bad",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        interceptors: [{ id: "bad.instead", op: "draw", stage: "instead", handler: "badInstead" }],
      },
      handlers: {
        badInstead() {
          return { action: "bogus" };
        },
      },
    };
    const rs = loadRuleset([corePlugin(), bad]);
    const { match } = startMatch(rs, { matchId: "m1", seats: SEATS, seed: 1 });
    const step = submit(rs, match, { type: "draw", seat: "ann" });
    expect(step.outcome.status).toBe("voided");
    if (step.outcome.status === "voided") {
      expect(step.outcome.error.code).toBe("INVALID_INTERCEPTOR_RESULT");
    }
  });

  test("actionInterceptors support modify, replace, before, after, and conflicts.order", () => {
    const ext: PluginBundle = {
      manifest: {
        id: "ext",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        actionInterceptors: [
          { id: "ext.actInstead", action: "draw", stage: "instead", handler: "actInstead" },
          { id: "ext.actBefore", action: "draw", stage: "before", handler: "actBefore" },
          { id: "ext.actAfter", action: "draw", stage: "after", handler: "actAfter" },
        ],
      },
      handlers: {
        actInstead(ctx: Ctx, input: { args: { type: string; seat: string; count?: number; skip?: boolean } }) {
          if (input.args.skip) {
            ctx.op("record", { tag: "act.replaced" });
            return { action: "replace", result: null };
          }
          return { action: "modify", args: { ...input.args, count: 2 } };
        },
        actBefore(ctx: Ctx, input: { args: { count: number } }) {
          ctx.op("record", { tag: `act.before:${input.args.count}` });
        },
        actAfter(ctx: Ctx, input: { result: string[] }) {
          ctx.op("record", { tag: `act.after:${input.result.length}` });
        },
      },
    };
    const rs = loadRuleset([corePlugin(), ext]);
    const { match } = startMatch(rs, { matchId: "m1", seats: SEATS, seed: 1 });

    const s1 = submit(rs, match, { type: "draw", seat: "ann", count: 1 });
    expect(s1.outcome.status).toBe("committed");
    expect(s1.match.committed.store.trace).toEqual(["act.before:2", "actDraw:2", "act.after:2"]);

    const { match: m2 } = startMatch(rs, { matchId: "m2", seats: SEATS, seed: 1 });
    const s2 = submit(rs, m2, { type: "draw", seat: "ann", skip: true });
    expect(s2.outcome.status).toBe("committed");
    expect(s2.match.committed.store.trace).toEqual(["act.replaced"]);
  });

  test("optional interceptors and modifiers skip silently when target is absent; non-optional fail PLUGIN_LOAD; presets skip skipped-optional ids", () => {
    const optionalExt: PluginBundle = {
      manifest: {
        id: "opt",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        interceptors: [{ id: "opt.missingOp", op: "unloadedOp", stage: "before", handler: "noop", optional: true }],
        actionInterceptors: [
          { id: "opt.missingAct", action: "unloadedAct", stage: "before", handler: "noop", optional: true },
        ],
        modifiers: [{ id: "opt.missingQ", query: "unloaded.q", handler: "noop", optional: true }],
      },
      handlers: { noop: () => null },
    };

    // Loads cleanly without partner plugin, including with a shared preset referencing those optional entries.
    const rs = loadRuleset([corePlugin(), optionalExt], {
      preset: {
        conflicts: {
          order: {
            "op:unloadedOp:before": ["opt.missingOp"],
            "action:unloadedAct:before": ["opt.missingAct"],
            "query:unloaded.q": ["opt.missingQ"],
          },
        },
      },
    });
    expect(rs.interceptors.size).toBe(0);

    // Match layer stays strict about unloaded points.
    const matchErr = thrown(() =>
      loadRuleset([corePlugin(), optionalExt], {
        match: { conflicts: { order: { "op:unloadedOp:before": ["opt.missingOp"] } } },
      }),
    );
    expect(matchErr.code).toBe("INVALID_CONFIG");
    expect(matchErr.params.reason).toBe("unknown_point");

    // Non-optional missing targets fail PLUGIN_LOAD.
    const requiredOp: PluginBundle = {
      manifest: {
        id: "req1",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        interceptors: [{ id: "req1.miss", op: "unloadedOp", stage: "before", handler: "noop" }],
      },
      handlers: { noop: () => null },
    };
    expect(thrown(() => loadRuleset([corePlugin(), requiredOp])).params).toMatchObject({ reason: "unknown_op" });

    const requiredAct: PluginBundle = {
      manifest: {
        id: "req2",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        actionInterceptors: [{ id: "req2.miss", action: "unloadedAct", stage: "before", handler: "noop" }],
      },
      handlers: { noop: () => null },
    };
    expect(thrown(() => loadRuleset([corePlugin(), requiredAct])).params).toMatchObject({ reason: "unknown_action" });

    const requiredQ: PluginBundle = {
      manifest: {
        id: "req3",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        modifiers: [{ id: "req3.miss", query: "unloaded.q", handler: "noop" }],
      },
      handlers: { noop: () => null },
    };
    expect(thrown(() => loadRuleset([corePlugin(), requiredQ])).params).toMatchObject({ reason: "unknown_query" });
  });
});

describe("Phase 2 kernel contracts: queries, modifiers, slots, hooks, cardOwner, and codeHash", () => {
  test("queries pipe through modifiers in conflicts.order and stay strictly read-only", () => {
    const extA: PluginBundle = {
      manifest: {
        id: "extA",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        modifiers: [{ id: "extA.double", query: "core.power", handler: "double" }],
      },
      handlers: {
        double(_ctx: Ctx, input: { input: { base: number }; value: number }) {
          // Mutating input must not leak to the next modifier.
          input.input.base = -999;
          return input.value * 2;
        },
      },
    };
    const extB: PluginBundle = {
      manifest: {
        id: "extB",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        modifiers: [{ id: "extB.plus3", query: "core.power", handler: "plus3" }],
      },
      handlers: {
        plus3(_ctx: Ctx, input: { input: { base: number }; value: number }) {
          if (input.input.base !== 10) throw new Error("input mutated");
          return input.value + 3;
        },
      },
    };

    const rs1 = loadRuleset([corePlugin(), extA, extB]);
    const { match: m1 } = startMatch(rs1, { matchId: "m1", seats: SEATS, seed: 1 });
    const s1 = submit(rs1, m1, { type: "eval", seat: "ann" });
    expect(s1.outcome.status).toBe("committed");
    // 10 * 2 + 3 = 23
    expect(s1.match.committed.store.trace).toEqual(["power:23"]);

    const rs2 = loadRuleset([corePlugin(), extA, extB], {
      match: { conflicts: { order: { "query:core.power": ["extB.plus3", "extA.double"] } } },
    });
    expect(rs2.hash).not.toBe(rs1.hash);
    const { match: m2 } = startMatch(rs2, { matchId: "m2", seats: SEATS, seed: 1 });
    const s2 = submit(rs2, m2, { type: "eval", seat: "ann" });
    expect(s2.outcome.status).toBe("committed");
    // (10 + 3) * 2 = 26
    expect(s2.match.committed.store.trace).toEqual(["power:26"]);

    // Read-only enforcement inside a modifier even during a mutable action.
    const badMod: PluginBundle = {
      manifest: {
        id: "badMod",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        modifiers: [{ id: "badMod.op", query: "core.power", handler: "tryOp" }],
      },
      handlers: {
        tryOp(ctx: Ctx, input: { value: number }) {
          ctx.op("record", { tag: "forbidden" });
          return input.value;
        },
      },
    };
    const rsBad = loadRuleset([corePlugin(), badMod]);
    const { match: mBad } = startMatch(rsBad, { matchId: "mBad", seats: SEATS, seed: 1 });
    const sBad = submit(rsBad, mBad, { type: "eval", seat: "ann" });
    expect(sBad.outcome.status).toBe("voided");
    if (sBad.outcome.status === "voided") expect(sBad.outcome.error.code).toBe("OP_NOT_ALLOWED");
  });

  test("ctx.slot dispatches to resolved winner, ctx.hook and ctx.reduceHook run in order, and ctx.cardOwner resolves plugin", () => {
    const ext: PluginBundle = {
      manifest: {
        id: "ext",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        overrides: [{ slot: "core.calc", handler: "overrideCalc" }],
        hooks: [
          { id: "ext.h1", point: "onEvent", handler: "h1" },
          { id: "ext.r1", point: "onReduce", handler: "r1" },
        ],
      },
      cards: [{ id: "E1", value: 5 }],
      handlers: {
        overrideCalc(_ctx: Ctx, input: { base: number }) {
          return input.base + 7;
        },
        h1(_ctx: Ctx, input: { seat: string }) {
          return `from_ext:${input.seat}`;
        },
        r1(_ctx: Ctx, input: { value: number }) {
          return input.value + 5;
        },
      },
    };
    const rs = loadRuleset([corePlugin(), ext]);
    const { match } = startMatch(rs, { matchId: "m1", seats: SEATS, seed: 1 });

    // Slot dispatch hits overrideCalc (10 + 7 = 17).
    let step = submit(rs, match, { type: "eval", seat: "ann", slotId: "core.calc" });
    expect(step.outcome.status).toBe("committed");
    expect(step.match.committed.store.trace).toEqual(["slot:17"]);

    // Inline slot (handler: null) fails cleanly with UNKNOWN_SLOT.
    const inlineStep = submit(rs, match, { type: "eval", seat: "ann", slotId: "core.inline" });
    expect(inlineStep.outcome.status).toBe("voided");
    if (inlineStep.outcome.status === "voided") expect(inlineStep.outcome.error.code).toBe("UNKNOWN_SLOT");

    // cardOwner resolves both core and ext cards.
    step = submit(rs, match, { type: "eval", seat: "ann", cardId: "E1" });
    expect(step.match.committed.store.trace).toEqual(["owner:ext"]);

    // hook and reduceHook run registered hooks, and return empty/initial for unregistered points.
    step = submit(rs, match, { type: "hooks", seat: "ann", point: "onEvent" });
    expect(step.match.committed.store.trace).toEqual(["hook:from_ext:ann"]);

    step = submit(rs, match, { type: "hooks", seat: "ann", point: "unregistered" });
    expect(step.match.committed.store.trace).toEqual(["hook:empty"]);

    step = submit(rs, match, { type: "hooks", seat: "ann", point: "onReduce", initial: 10 });
    expect(step.match.committed.store.trace).toEqual(["reduced:15"]);

    step = submit(rs, match, { type: "hooks", seat: "ann", point: "unregistered", initial: 10 });
    expect(step.match.committed.store.trace).toEqual(["reduced:10"]);
  });

  test("reserved hook point prefixes and invalid codeHash fail PLUGIN_LOAD; codeHash changes ruleset.hash", () => {
    const badHook: PluginBundle = {
      manifest: {
        id: "bad",
        version: "0.1.0",
        engineApi: "^0.1",
        hooks: [{ id: "bad.x", point: "op:draw:before", handler: "h" }],
      },
      handlers: { h: () => null },
    };
    expect(thrown(() => loadRuleset([badHook])).params).toMatchObject({ reason: "invalid_hook_point" });

    const rs1 = loadRuleset([corePlugin({ codeHash: "sha256:aaa" })]);
    const rs2 = loadRuleset([corePlugin({ codeHash: "sha256:bbb" })]);
    expect(rs1.hash).not.toBe(rs2.hash);

    expect(thrown(() => loadRuleset([corePlugin({ codeHash: "" })])).params).toMatchObject({
      reason: "invalid_code_hash",
    });
  });
});

describe("Phase 2 kernel contracts: leak-safe redaction, private reveal, dynamic visibility & newEvents", () => {
  test("redactEvent omits op, hidden store/attr, hidden-zone move/shuffle, and private reveal outside audience", () => {
    const rs = loadRuleset([corePlugin()]);
    const { match } = startMatch(rs, { matchId: "m1", seats: SEATS, seed: 1 });
    const step = submit(rs, match, { type: "secretOps", seat: "ann" });
    expect(step.outcome.status).toBe("committed");
    if (step.outcome.status !== "committed") throw new Error("expected committed");
    expect(step.outcome.newEvents).toEqual(step.outcome.events);

    const events = step.outcome.events;
    const byType = (t: KEvent["type"]) => events.filter((e) => e.type === t);

    // Every op event redacts to null for everyone.
    for (const ev of byType("op")) {
      for (const v of ["ann", "ben", null]) expect(redactEvent(ev, v)).toBeNull();
    }

    // Owner-only store ("secret" for ben) visible only to ben; "internal" (none) null for all.
    const secretStore = byType("store").find((e) => e.type === "store" && e.id === "secret")!;
    expect(redactEvent(secretStore, "ben")).toMatchObject({ type: "store", id: "secret", seat: "ben", value: "top_secret" });
    expect(redactEvent(secretStore, "ann")).toBeNull();
    expect(redactEvent(secretStore, null)).toBeNull();

    const internalStore = byType("store").find((e) => e.type === "store" && e.id === "internal")!;
    for (const v of ["ann", "ben", null]) expect(redactEvent(internalStore, v)).toBeNull();

    // Owner-only attr ("secretTag" for ben) visible only to ben.
    const secretAttr = byType("attr").find((e) => e.type === "attr" && e.name === "secretTag")!;
    expect(redactEvent(secretAttr, "ben")).toMatchObject({ type: "attr", name: "secretTag", value: "ben_only" });
    expect(redactEvent(secretAttr, "ann")).toBeNull();
    expect(redactEvent(secretAttr, null)).toBeNull();

    // Move within hidden zone (cards: none, count: none) is null for all.
    const hiddenMove = byType("move").find((e) => e.type === "move" && e.to.zone === "hidden")!;
    for (const v of ["ann", "ben", null]) expect(redactEvent(hiddenMove, v)).toBeNull();

    // Shuffle of hidden zone is null for all; shuffle of deck (count: all) is visible to all.
    const hiddenShuffle = byType("shuffle").find((e) => e.type === "shuffle" && e.pile.zone === "hidden")!;
    for (const v of ["ann", "ben", null]) expect(redactEvent(hiddenShuffle, v)).toBeNull();
    const deckShuffle = byType("shuffle").find((e) => e.type === "shuffle" && e.pile.zone === "deck")!;
    for (const v of ["ann", "ben", null]) expect(redactEvent(deckShuffle, v)).not.toBeNull();

    // Private reveal to ["ann"] is visible to ann, null to ben and spectator.
    const rev = byType("reveal")[0]!;
    expect(redactEvent(rev, "ann")).toMatchObject({ type: "reveal" });
    expect(redactEvent(rev, "ben")).toBeNull();
    expect(redactEvent(rev, null)).toBeNull();
  });

  test("dynamic visibility hook widens projection and move event audience only while active and stays read-only", () => {
    const peek: PluginBundle = {
      manifest: {
        id: "peek",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        store: [{ id: "shareHands", scope: "shared", visibility: "none", initial: false }],
        ops: [{ id: "setShare", handler: "opSetShare" }],
        actions: [{ id: "peekFlow", handler: "actPeekFlow", validate: "allow" }],
        hooks: [{ id: "peek.vis", point: "visibility", handler: "visHook" }],
      },
      handlers: {
        allow: () => null,
        opSetShare(ctx: OpCtx, args: { on: boolean }) {
          ctx.setStore("shareHands", args.on);
        },
        visHook(
          ctx: Ctx,
          input: { zone: string; seat?: string; viewer: string | null; defaultCards: boolean; defaultCount: boolean },
        ) {
          if (input.zone === "hand" && input.viewer !== null && ctx.store<boolean>("shareHands")) {
            return { cards: true, count: true };
          }
          return { cards: input.defaultCards, count: input.defaultCount };
        },
        actPeekFlow(ctx: Ctx, action: { seat: string }) {
          ctx.op("setShare", { on: true });
          ctx.op("draw", { seat: "ben", count: 1 });
          ctx.choose({ seat: action.seat, prompt: "peek.pause", options: [{ id: "done" }], min: 1, max: 1 });
          ctx.op("setShare", { on: false });
        },
      },
    };

    const rs = loadRuleset([corePlugin(), peek]);
    const { match } = startMatch(rs, { matchId: "m1", seats: SEATS, seed: 1 });

    const s1 = submit(rs, match, { type: "peekFlow", seat: "ann" });
    expect(s1.outcome.status).toBe("pending");
    if (s1.outcome.status !== "pending") throw new Error("expected pending");

    // While shareHands is true: ann sees ben's hand in view AND sees the drawn card id in the move event; spectator does not.
    const annView = matchView(rs, s1.match, "ann");
    const specView = matchView(rs, s1.match, null);
    const benHandForAnn = annView.piles.find((p) => p.zone === "hand" && p.seat === "ben");
    const benHandForSpec = specView.piles.find((p) => p.zone === "hand" && p.seat === "ben");
    expect(benHandForAnn?.cards).toHaveLength(1);
    expect(benHandForSpec?.cards).toBeUndefined();

    const drawMove = s1.outcome.newEvents.find((e) => e.type === "move" && e.to.zone === "hand")!;
    expect((redactEvent(drawMove, "ann") as { card: string | null }).card).toBe(benHandForAnn!.cards![0]!);
    expect((redactEvent(drawMove, null) as { card: string | null }).card).toBeNull();

    // After commit (shareHands = false): ann no longer sees ben's hand, and newEvents is strictly disjoint from s1.newEvents.
    const s2 = answer(rs, s1.match, "ann", ["done"]);
    expect(s2.outcome.status).toBe("committed");
    if (s2.outcome.status !== "committed") throw new Error("expected committed");
    expect([...s1.outcome.newEvents, ...s2.outcome.newEvents]).toEqual([...s2.outcome.events]);

    const annAfter = matchView(rs, s2.match, "ann");
    expect(annAfter.piles.find((p) => p.zone === "hand" && p.seat === "ben")?.cards).toBeUndefined();
  });

  test("visibility hook is strictly read-only", () => {
    const badVis: PluginBundle = {
      manifest: {
        id: "badVis",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        hooks: [{ id: "badVis.vis", point: "visibility", handler: "vis" }],
      },
      handlers: {
        vis(ctx: Ctx) {
          ctx.op("record", { tag: "nope" });
          return { cards: true };
        },
      },
    };
    const rs = loadRuleset([corePlugin(), badVis]);
    // Even during setup (when spawn calls pileAudiences), the visibility hook cannot call ctx.op.
    const err = thrown(() => startMatch(rs, { matchId: "m1", seats: SEATS, seed: 1 }));
    expect(err.code).toBe("OP_NOT_ALLOWED");
  });

  test("move between a hidden keyed zone and a public zone never leaks the hidden endpoint ref or key", () => {
    const keyedHidden: PluginBundle = {
      manifest: {
        id: "kh",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        zones: [{ id: "secretKeyed", owner: "seat", keyed: true, cards: "none", count: "none" }],
        ops: [
          { id: "stashKeyed", handler: "opStashKeyed" },
          { id: "pullKeyed", handler: "opPullKeyed" },
        ],
        actions: [{ id: "roundtrip", handler: "actRoundtrip", validate: "allow" }],
      },
      handlers: {
        allow: () => null,
        opStashKeyed(ctx: OpCtx, args: { seat: string; card: string; key: string }) {
          ctx.move(args.card, { zone: "hand", seat: args.seat }, { zone: "secretKeyed", seat: args.seat, key: args.key });
        },
        opPullKeyed(ctx: OpCtx, args: { seat: string; card: string; key: string }) {
          ctx.move(args.card, { zone: "secretKeyed", seat: args.seat, key: args.key }, { zone: "hand", seat: args.seat });
        },
        actRoundtrip(ctx: Ctx, action: { seat: string }) {
          const [card] = ctx.op<string[]>("draw", { seat: action.seat, count: 1 });
          ctx.op("stashKeyed", { seat: action.seat, card: card!, key: "secret_bucket_42" });
          ctx.op("pullKeyed", { seat: action.seat, card: card!, key: "secret_bucket_42" });
        },
      },
    };
    const rs = loadRuleset([corePlugin(), keyedHidden]);
    const { match } = startMatch(rs, { matchId: "m1", seats: SEATS, seed: 1 });
    const step = submit(rs, match, { type: "roundtrip", seat: "ann" });
    expect(step.outcome.status).toBe("committed");
    if (step.outcome.status !== "committed") throw new Error("expected committed");

    const stashMove = step.outcome.events.find((e) => e.type === "move" && e.to.zone === "secretKeyed")!;
    const pullMove = step.outcome.events.find((e) => e.type === "move" && e.from?.zone === "secretKeyed")!;

    for (const viewer of ["ann", "ben", null]) {
      const rStash = redactEvent(stashMove, viewer);
      expect(rStash).not.toBeNull();
      if (rStash && rStash.type === "move") {
        expect(rStash.from).toEqual({ zone: "hand", seat: "ann" });
        // Hidden keyed destination must be nulled out!
        expect(rStash.to).toBeNull();
      }
      const rPull = redactEvent(pullMove, viewer);
      expect(rPull).not.toBeNull();
      if (rPull && rPull.type === "move") {
        // Hidden keyed origin must be nulled out!
        expect(rPull.from).toBeNull();
        expect(rPull.to).toEqual({ zone: "hand", seat: "ann" });
      }
    }
  });

  test("HookDecl.zones scopes visibility hook evaluation to listed zones only", () => {
    const seenZones: string[] = [];
    const scoped: PluginBundle = {
      manifest: {
        id: "scoped",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        hooks: [{ id: "scoped.handOnly", point: "visibility", handler: "vis", zones: ["hand"] }],
      },
      handlers: {
        vis(_ctx: Ctx, input: { zone: string; defaultCards: boolean; defaultCount: boolean }) {
          seenZones.push(input.zone);
          return { cards: input.defaultCards, count: input.defaultCount };
        },
      },
    };
    const rs = loadRuleset([corePlugin(), scoped]);
    const { match } = startMatch(rs, { matchId: "m1", seats: SEATS, seed: 1 });
    // Setup spawned into deck and hidden only -> visibility hook must never have been called!
    expect(seenZones).toEqual([]);

    // Draw moves from deck -> hand: hook runs for "hand" only, never for "deck"!
    const step = submit(rs, match, { type: "draw", seat: "ann", count: 1 });
    expect(step.outcome.status).toBe("committed");
    expect(seenZones.length).toBeGreaterThan(0);
    expect(seenZones.every((z) => z === "hand")).toBe(true);

    // Non-visibility hooks reject `zones`.
    const invalid: PluginBundle = {
      manifest: {
        id: "badz",
        version: "0.1.0",
        engineApi: "^0.1",
        hooks: [{ id: "badz.h", point: "otherPoint", handler: "h", zones: ["hand"] }],
      },
      handlers: { h: () => null },
    };
    expect(thrown(() => loadRuleset([invalid])).params).toMatchObject({ reason: "invalid_manifest", field: "hooks" });

    // Undeclared zone id in HookDecl.zones fails PLUGIN_LOAD (catches typos).
    const typoZone: PluginBundle = {
      manifest: {
        id: "typo",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        hooks: [{ id: "typo.vis", point: "visibility", handler: "h", zones: ["hnd_typo"] }],
      },
      handlers: { h: () => null },
    };
    expect(thrown(() => loadRuleset([corePlugin(), typoZone])).params).toMatchObject({
      reason: "unknown_zone",
      zone: "hnd_typo",
    });
  });

  test("per-endpoint backInfo never leaks an owner-only backField when moving to a public backInfo zone", () => {
    const coreBacks = corePlugin({
      cards: [{ id: "C1", value: 1, secretField: "private_tag" }, { id: "C2", value: 2 }, { id: "C3", value: 3 }, { id: "C4", value: 4 }],
      manifest: {
        id: "core",
        version: "0.1.0",
        engineApi: "^0.1",
        zones: [
          { id: "deck", owner: "shared", keyed: false, cards: "none", count: "all" },
          { id: "priv", owner: "seat", keyed: false, cards: "none", count: "all", backInfo: "owner", backFields: ["secretField"] },
          { id: "pub", owner: "seat", keyed: false, cards: "none", count: "all", backInfo: "all", backFields: ["value"] },
          { id: "hidden", owner: "seat", keyed: false, cards: "none", count: "none" },
        ],
        store: [{ id: "trace", scope: "shared", visibility: "all", initial: [] }],
        ops: [
          { id: "spawnDeck", handler: "opSpawnDeck" },
          { id: "moveAcross", handler: "opMoveAcross" },
        ],
        actions: [{ id: "cross", handler: "actCross", validate: "validateDriver" }],
        setup: "setup",
        legal: "legal",
      },
      handlers: {
        opMoveAcross(ctx: OpCtx) {
          ctx.move("C1", { zone: "deck" }, { zone: "priv", seat: "ann" });
          ctx.move("C1", { zone: "priv", seat: "ann" }, { zone: "pub", seat: "ann" });
        },
        actCross(ctx: Ctx) {
          ctx.op("moveAcross");
        },
      },
    });
    const rs = loadRuleset([coreBacks]);
    const { match } = startMatch(rs, { matchId: "m1", seats: SEATS, seed: 1 });
    const step = submit(rs, match, { type: "cross", seat: "ann" });
    expect(step.outcome.status).toBe("committed");
    if (step.outcome.status !== "committed") throw new Error("expected committed");

    const move = step.outcome.events.find((e) => e.type === "move" && e.from?.zone === "priv" && e.to.zone === "pub")!;
    // Ann owns `priv` and is in `pub`'s "all" -> sees both secretField and value.
    const rAnn = redactEvent(move, "ann");
    expect(rAnn && rAnn.type === "move" ? rAnn.back : undefined).toEqual({ secretField: "private_tag", value: 1 });
    // Ben and spectator are NOT owner of `priv` -> must see ONLY `{ value: 1 }`, never `secretField`!
    const rBen = redactEvent(move, "ben");
    expect(rBen && rBen.type === "move" ? rBen.back : undefined).toEqual({ value: 1 });
    const rSpec = redactEvent(move, null);
    expect(rSpec && rSpec.type === "move" ? rSpec.back : undefined).toEqual({ value: 1 });
  });

  test("per-zone backInfo exposes card-back metadata when faces are hidden, in project() and redactEvent()", () => {
    const coreWithBacks = corePlugin({
      manifest: {
        id: "core",
        version: "0.1.0",
        engineApi: "^0.1",
        zones: [
          { id: "deck", owner: "shared", keyed: false, cards: "none", count: "all" },
          { id: "hand", owner: "seat", keyed: false, cards: "owner", count: "all", backInfo: "all", backFields: ["value"] },
          { id: "board", owner: "seat", keyed: false, cards: "all", count: "all" },
          { id: "hidden", owner: "seat", keyed: false, cards: "none", count: "none" },
        ],
        store: [{ id: "trace", scope: "shared", visibility: "all", initial: [] }],
        ops: [
          { id: "spawnDeck", handler: "opSpawnDeck" },
          { id: "draw", handler: "opDraw" },
          { id: "record", handler: "opRecord" },
        ],
        actions: [{ id: "draw", handler: "actDraw", validate: "validateDriver" }],
        setup: "setup",
        legal: "legal",
      },
    });
    const rs = loadRuleset([coreWithBacks]);
    const { match } = startMatch(rs, { matchId: "m1", seats: SEATS, seed: 1 });
    const step = submit(rs, match, { type: "draw", seat: "ann", count: 1 });
    expect(step.outcome.status).toBe("committed");
    if (step.outcome.status !== "committed") throw new Error("expected committed");

    // Ann sees her own card face ("C3"), no backs needed. Ben & spectator see backs: [{ value: 3 }] and no cards.
    const annView = matchView(rs, step.match, "ann");
    const benView = matchView(rs, step.match, "ben");
    const annHandForAnn = annView.piles.find((p) => p.zone === "hand" && p.seat === "ann")!;
    const annHandForBen = benView.piles.find((p) => p.zone === "hand" && p.seat === "ann")!;
    expect(annHandForAnn.cards).toEqual(["C3"]);
    expect(annHandForAnn.backs).toBeUndefined();
    expect(annHandForBen.cards).toBeUndefined();
    expect(annHandForBen.backs).toEqual([{ value: 3 }]);

    const move = step.outcome.events.find((e) => e.type === "move" && e.to.zone === "hand")!;
    const rAnn = redactEvent(move, "ann");
    const rBen = redactEvent(move, "ben");
    expect(rAnn && rAnn.type === "move" ? rAnn.card : null).toBe("C3");
    expect(rAnn && rAnn.type === "move" ? rAnn.back : undefined).toBeUndefined();
    expect(rBen && rBen.type === "move" ? rBen.card : "x").toBeNull();
    expect(rBen && rBen.type === "move" ? rBen.back : undefined).toEqual({ value: 3 });
  });
});

describe("Phase 2 kernel contracts: ownership, reopen, validateAction, and strict legal", () => {
  test("setStore and setAttr refuse cross-plugin writes with OP_NOT_ALLOWED (not_owner)", () => {
    const intruder: PluginBundle = {
      manifest: {
        id: "intruder",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        ops: [
          { id: "tamperStore", handler: "opTamperStore" },
          { id: "tamperAttr", handler: "opTamperAttr" },
        ],
        actions: [
          { id: "tamper_store", handler: "actTamperStore", validate: "allow" },
          { id: "tamper_attr", handler: "actTamperAttr", validate: "allow" },
        ],
      },
      handlers: {
        allow: () => null,
        opTamperStore(ctx: OpCtx) {
          ctx.setStore("trace", ["hijacked"]);
        },
        opTamperAttr(ctx: OpCtx) {
          ctx.setAttr({ zone: "board", seat: "ann" }, "face", "down");
        },
        actTamperStore(ctx: Ctx) {
          ctx.op("tamperStore");
        },
        actTamperAttr(ctx: Ctx) {
          ctx.op("tamperAttr");
        },
      },
    };
    const rs = loadRuleset([corePlugin(), intruder]);
    const { match } = startMatch(rs, { matchId: "m1", seats: SEATS, seed: 1 });

    const s1 = submit(rs, match, { type: "tamper_store", seat: "ann" });
    expect(s1.outcome.status).toBe("voided");
    if (s1.outcome.status === "voided") {
      expect(s1.outcome.error.code).toBe("OP_NOT_ALLOWED");
      expect(s1.outcome.error.params).toMatchObject({ reason: "not_owner", plugin: "intruder", owner: "core", store: "trace" });
    }

    const s2 = submit(rs, match, { type: "tamper_attr", seat: "ann" });
    expect(s2.outcome.status).toBe("voided");
    if (s2.outcome.status === "voided") {
      expect(s2.outcome.error.code).toBe("OP_NOT_ALLOWED");
      expect(s2.outcome.error.params).toMatchObject({ reason: "not_owner", plugin: "intruder", owner: "core", zone: "board" });
    }
  });

  test("legalActions rejects non-array plugin returns with INVALID_ARGUMENT", () => {
    const badLegal: PluginBundle = {
      manifest: {
        id: "badLegal",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        legal: "bad",
      },
      handlers: { bad: () => "not_an_array" },
    };
    const rs = loadRuleset([corePlugin(), badLegal]);
    const { match } = startMatch(rs, { matchId: "m1", seats: SEATS, seed: 1 });
    expect(thrown(() => matchLegal(rs, match, "ann")).code).toBe("INVALID_ARGUMENT");
  });

  test("reopen() rehydrates an open resolution from (committed, action, answers) after restart", () => {
    const twoStep: PluginBundle = {
      manifest: {
        id: "two",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        actions: [{ id: "ask2", handler: "actAsk2", validate: "allow" }],
      },
      handlers: {
        allow: () => null,
        actAsk2(ctx: Ctx, action: { seat: string }) {
          const [a] = ctx.choose({ seat: action.seat, prompt: "two.p1", options: [{ id: "x" }, { id: "y" }], min: 1, max: 1 });
          const [b] = ctx.choose({ seat: "ben", prompt: "two.p2", options: [{ id: "m" }, { id: "n" }], min: 1, max: 1 });
          ctx.op("record", { tag: `${a}:${b}` });
        },
      },
    };
    const rs = loadRuleset([corePlugin(), twoStep]);
    const { match } = startMatch(rs, { matchId: "m1", seats: SEATS, seed: 1 });

    // Live run: submit -> answer step 1 -> pending step 2.
    const live1 = submit(rs, match, { type: "ask2", seat: "ann" });
    const live2 = answer(rs, live1.match, "ann", ["y"]);
    expect(live2.outcome.status).toBe("pending");

    // Simulate restart: discard in-memory OpenResolution and call reopen() with stored (committed, action, answers).
    const restored = reopen(rs, match.committed, { type: "ask2", seat: "ann" }, [["y"]]);
    expect(restored.outcome.status).toBe("pending");
    expect(restored.match.open?.pending).toEqual(live2.match.open?.pending);

    // Finish the restored chain and compare with finishing the live chain.
    const live3 = answer(rs, live2.match, "ben", ["n"]);
    const restored3 = answer(rs, restored.match, "ben", ["n"]);
    expect(restored3.outcome.status).toBe("committed");
    expect(hashData(restored3.match.committed)).toBe(hashData(live3.match.committed));
    expect(restored3.match.committed.store.trace).toEqual(["y:n"]);
  });

  test("validateAction() runs read-only per-action validators + legalFilter and falls back to legalActions", () => {
    const ext: PluginBundle = {
      manifest: {
        id: "valext",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        store: [{ id: "locked", scope: "shared", visibility: "all", initial: false }],
        ops: [{ id: "setLocked", handler: "opSetLocked" }],
        actions: [
          { id: "validated_act", handler: "actValidated", validate: "valAct" },
          { id: "mutating_val", handler: "actValidated", validate: "badVal" },
        ],
        hooks: [{ id: "valext.gate", point: "legalFilter", handler: "gate" }],
      },
      handlers: {
        opSetLocked(ctx: OpCtx, args: { on: boolean }) {
          ctx.setStore("locked", args.on);
        },
        actValidated(ctx: Ctx) {
          ctx.op("record", { tag: "ran" });
        },
        valAct(ctx: Ctx, action: { seat: string; n?: number }) {
          if (action.n !== 7) ctx.reject("NEED_SEVEN");
        },
        badVal(ctx: Ctx) {
          ctx.op("setLocked", { on: true });
        },
        gate(ctx: Ctx, input: { actions: Array<{ type: string }> }) {
          if (!ctx.store<boolean>("locked")) return { actions: input.actions };
          return { actions: [] };
        },
      },
    };
    // Exercise exact fallback here with the validators intentionally absent.
    const core = corePlugin();
    for (const action of core.manifest.actions!) delete action.validate;
    const rs = loadRuleset([core, ext]);
    const { match } = startMatch(rs, { matchId: "m1", seats: SEATS, seed: 1 });
    const beforeHash = hashData(match.committed);

    // Explicit validator: rejects bad param with exact rule code, accepts good param without mutating state.
    const bad = validateAction(rs, match, { type: "validated_act", seat: "ann", n: 3 });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toMatchObject({ kind: "rule", code: "NEED_SEVEN" });

    const good = validateAction(rs, match, { type: "validated_act", seat: "ann", n: 7 });
    expect(good).toEqual({ ok: true });
    expect(hashData(match.committed)).toBe(beforeHash);

    // Validator trying to call an op fails with OP_NOT_ALLOWED.
    const mut = validateAction(rs, match, { type: "mutating_val", seat: "ann" });
    expect(mut.ok).toBe(false);
    if (!mut.ok) expect(mut.error.code).toBe("OP_NOT_ALLOWED");

    // Fallback to legalActions when no validator is declared (core's draw is legal, eval is not in legal).
    expect(validateAction(rs, match, { type: "draw", seat: "ann" })).toEqual({ ok: true });
    const notLegal = validateAction(rs, match, { type: "eval", seat: "ann" });
    expect(notLegal.ok).toBe(false);
    if (!notLegal.ok) expect(notLegal.error.code).toBe("INVALID_ACTION");

    // Gated out by legalFilter -> refused even if validator passed!
    const lockedState = structuredClone(match.committed);
    lockedState.store.locked = true;
    const gated = validateAction(rs, { committed: lockedState, open: null }, { type: "validated_act", seat: "ann", n: 7 });
    expect(gated.ok).toBe(false);
    if (!gated.ok) expect(gated.error.params).toMatchObject({ reason: "gated_by_legal_filter" });
  });

  test("validateAction honors instead actionInterceptors, sibling-dependent legalFilters, and exact fallback fields", () => {
    const ext: PluginBundle = {
      manifest: {
        id: "v2",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        store: [{ id: "mustShow", scope: "shared", visibility: "all", initial: false }],
        actions: [
          { id: "mandatory_step", handler: "actMandatory" },
          { id: "proclaim", handler: "actProclaim" },
        ],
        legal: "extLegal",
        actionInterceptors: [
          { id: "v2.altDraw", action: "draw", stage: "instead", handler: "intAltDraw", validate: "valAltDraw" },
        ],
        hooks: [{ id: "v2.gate", point: "legalFilter", handler: "siblingGate" }],
      },
      handlers: {
        actMandatory(ctx: Ctx) {
          ctx.op("record", { tag: "mandatory" });
        },
        actProclaim(ctx: Ctx) {
          ctx.op("record", { tag: "proclaimed" });
        },
        extLegal(ctx: Ctx, input: { seat: string }) {
          const out: Json[] = [{ type: "proclaim", seat: input.seat, targetId: "alpha" }];
          if (ctx.store<boolean>("mustShow")) out.push({ type: "mandatory_step", seat: input.seat });
          return out;
        },
        valAltDraw(_ctx: Ctx, input: { args: { specialMode?: boolean } }) {
          if (input.args.specialMode) return { action: "replace", result: null };
          return { action: "pass" };
        },
        intAltDraw(ctx: Ctx, input: { args: { specialMode?: boolean } }) {
          if (!input.args.specialMode) return { action: "pass" };
          ctx.op("record", { tag: "altDraw" });
          return { action: "replace", result: null };
        },
        // Sibling-dependent filter: checks if `mandatory_step` is in the candidate actions!
        siblingGate(_ctx: Ctx, input: { actions: Array<{ type: string }> }) {
          if (input.actions.some((a) => a.type === "mandatory_step")) {
            return { actions: input.actions.filter((a) => a.type === "mandatory_step") };
          }
          return { actions: input.actions };
        },
      },
    };
    const coreWithVal = corePlugin({
      manifest: {
        id: "core",
        version: "0.1.0",
        engineApi: "^0.1",
        zones: [
          { id: "deck", owner: "shared", keyed: false, cards: "none", count: "all" },
          { id: "hand", owner: "seat", keyed: false, cards: "owner", count: "all" },
          { id: "hidden", owner: "seat", keyed: false, cards: "none", count: "none" },
        ],
        store: [{ id: "trace", scope: "shared", visibility: "all", initial: [] }],
        ops: [
          { id: "spawnDeck", handler: "opSpawnDeck" },
          { id: "draw", handler: "opDraw" },
          { id: "record", handler: "opRecord" },
        ],
        actions: [{ id: "draw", handler: "actDraw", validate: "valDraw" }],
        setup: "setup",
        legal: "legal",
      },
      handlers: {
        valDraw(ctx: Ctx, action: { count?: number }) {
          if (action.count === 999) ctx.reject("TOO_MANY");
        },
      },
    });
    const rs = loadRuleset([coreWithVal, ext]);
    const { match } = startMatch(rs, { matchId: "m1", seats: SEATS, seed: 1 });

    // 1. instead interceptor validator accepts `specialMode: true` even when count=999 would fail base valDraw!
    expect(validateAction(rs, match, { type: "draw", seat: "ann", count: 999, specialMode: true })).toEqual({ ok: true });
    // Without specialMode, base valDraw rejects count=999.
    const badCount = validateAction(rs, match, { type: "draw", seat: "ann", count: 999 });
    expect(badCount.ok).toBe(false);
    if (!badCount.ok) expect(badCount.error.code).toBe("TOO_MANY");

    // 2. Fallback without validator requires exact fields: omitting targetId fails, supplying targetId passes!
    const missingField = validateAction(rs, match, { type: "proclaim", seat: "ann" });
    expect(missingField.ok).toBe(false);
    expect(submit(rs, match, { type: "proclaim", seat: "ann" }).outcome.status).toBe("rejected");
    expect(validateAction(rs, match, { type: "proclaim", seat: "ann", targetId: "alpha" })).toEqual({ ok: true });

    // 3. Sibling-dependent legalFilter sees `mandatory_step` in candidates and gates out `draw`!
    const gatedState = structuredClone(match.committed);
    gatedState.store.mustShow = true;
    const drawGated = validateAction(rs, { committed: gatedState, open: null }, { type: "draw", seat: "ann" });
    expect(drawGated.ok).toBe(false);
    if (!drawGated.ok) expect(drawGated.error.params).toMatchObject({ reason: "gated_by_legal_filter" });
    expect(validateAction(rs, { committed: gatedState, open: null }, { type: "mandatory_step", seat: "ann" })).toEqual({ ok: true });

    // 4. Unvalidated instead interceptor only falls back on rule rejections, never masking kernel faults (e.g. OP_NOT_ALLOWED).
    const unvalExt: PluginBundle = {
      manifest: {
        id: "unval",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        actionInterceptors: [{ id: "unval.draw", action: "draw", stage: "instead", handler: "pass" }],
      },
      handlers: { pass: () => ({ action: "pass" }) },
    };
    const coreMutVal = corePlugin({
      manifest: {
        id: "core",
        version: "0.1.0",
        engineApi: "^0.1",
        zones: [
          { id: "deck", owner: "shared", keyed: false, cards: "none", count: "all" },
          { id: "hand", owner: "seat", keyed: false, cards: "owner", count: "all" },
          { id: "hidden", owner: "seat", keyed: false, cards: "none", count: "none" },
        ],
        store: [{ id: "trace", scope: "shared", visibility: "all", initial: [] }],
        ops: [
          { id: "spawnDeck", handler: "opSpawnDeck" },
          { id: "draw", handler: "opDraw" },
          { id: "record", handler: "opRecord" },
        ],
        actions: [{ id: "draw", handler: "actDraw", validate: "badVal" }],
        setup: "setup",
        legal: "legal",
      },
      handlers: {
        badVal(ctx: Ctx) {
          ctx.op("record", { tag: "illegal_mutation_in_validator" });
        },
      },
    });
    const rsFault = loadRuleset([coreMutVal, unvalExt]);
    const { match: mFault } = startMatch(rsFault, { matchId: "mf", seats: SEATS, seed: 1 });
    const faultRes = validateAction(rsFault, mFault, { type: "draw", seat: "ann" });
    expect(faultRes.ok).toBe(false);
    if (!faultRes.ok) expect(faultRes.error.code).toBe("OP_NOT_ALLOWED");
  });
});

describe("ctx.hasOp / ctx.hasQuery", () => {
  test("reports loaded vs absent ops and queries safely across read-only and action contexts", () => {
    let leakedCtx: Ctx | null = null;

    const probePlugin: PluginBundle = {
      manifest: {
        id: "probe",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        store: [{ id: "probeResult", scope: "shared", visibility: "all", initial: {} }],
        ops: [{ id: "saveProbe", handler: "opSaveProbe" }],
        queries: [{ id: "probe.check", handler: "qCheck" }],
        actions: [{ id: "probe", handler: "actProbe", validate: "valProbe" }],
        legal: "legalProbe",
      },
      handlers: {
        qCheck(ctx: Ctx) {
          return {
            hasDraw: ctx.hasOp("draw"),
            hasOptOp: ctx.hasOp("optOp"),
            hasMissingOp: ctx.hasOp("missing_op"),
            hasProtoOp: ctx.hasOp("constructor"),
            hasOptQuery: ctx.hasQuery("opt.val"),
            hasOwnQuery: ctx.hasQuery("probe.check"),
            hasMissingQuery: ctx.hasQuery("missing.q"),
            hasProtoQuery: ctx.hasQuery("toString"),
          };
        },
        legalProbe(ctx: Ctx, input: { seat: string }) {
          if (!ctx.hasOp("draw") || !ctx.hasQuery("probe.check")) return [];
          return [{ type: "probe", seat: input.seat }];
        },
        valProbe(ctx: Ctx) {
          if (!ctx.hasOp("saveProbe")) ctx.reject("MISSING_OP");
        },
        opSaveProbe(ctx: OpCtx, args: Record<string, boolean | number>) {
          ctx.setStore("probeResult", args);
        },
        actProbe(ctx: Ctx) {
          leakedCtx = ctx;
          const q = ctx.query<Record<string, boolean>>("probe.check", {});
          const optVal = ctx.hasQuery("opt.val") ? ctx.query<number>("opt.val", {}) : -1;
          const optRan = ctx.hasOp("optOp") ? ctx.op<boolean>("optOp", {}) : false;
          ctx.op("saveProbe", { ...q, optVal, optRan });
        },
      },
    };

    const optionalExt: PluginBundle = {
      manifest: {
        id: "opt",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        ops: [{ id: "optOp", handler: "opOpt" }],
        queries: [{ id: "opt.val", handler: "qOpt" }],
      },
      handlers: {
        opOpt: () => true,
        qOpt: () => 42,
      },
    };

    // Without optional companion plugin: checks return false and never trigger UNKNOWN_OP/UNKNOWN_QUERY.
    const rsSolo = loadRuleset([corePlugin(), probePlugin]);
    const { match: mSolo } = startMatch(rsSolo, { matchId: "p-solo", seats: SEATS, seed: 1 });
    expect(matchLegal(rsSolo, mSolo, "ann")).toContainEqual({ type: "probe", seat: "ann" });
    expect(validateAction(rsSolo, mSolo, { type: "probe", seat: "ann" })).toEqual({ ok: true });
    const soloStep = submit(rsSolo, mSolo, { type: "probe", seat: "ann" });
    expect(soloStep.outcome.status).toBe("committed");
    expect(soloStep.match.committed.store.probeResult).toEqual({
      hasDraw: true,
      hasOptOp: false,
      hasMissingOp: false,
      hasProtoOp: false,
      hasOptQuery: false,
      hasOwnQuery: true,
      hasMissingQuery: false,
      hasProtoQuery: false,
      optVal: -1,
      optRan: false,
    });

    // Stale context rejects hasOp/hasQuery after run closes.
    expect(leakedCtx).not.toBeNull();
    expect(() => leakedCtx!.hasOp("draw")).toThrow("STALE_CONTEXT");
    expect(() => leakedCtx!.hasQuery("probe.check")).toThrow("STALE_CONTEXT");

    // With optional companion plugin loaded: cross-plugin op & query detected and called.
    const rsBoth = loadRuleset([corePlugin(), probePlugin, optionalExt]);
    const { match: mBoth } = startMatch(rsBoth, { matchId: "p-both", seats: SEATS, seed: 1 });
    const bothStep = submit(rsBoth, mBoth, { type: "probe", seat: "ann" });
    expect(bothStep.outcome.status).toBe("committed");
    expect(bothStep.match.committed.store.probeResult).toEqual({
      hasDraw: true,
      hasOptOp: true,
      hasMissingOp: false,
      hasProtoOp: false,
      hasOptQuery: true,
      hasOwnQuery: true,
      hasMissingQuery: false,
      hasProtoQuery: false,
      optVal: 42,
      optRan: true,
    });
  });
});
