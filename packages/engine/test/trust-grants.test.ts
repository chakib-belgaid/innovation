import { describe, expect, test } from "bun:test";
import {
  KernelError,
  loadRuleset,
  startMatch,
  submit,
  type Ctx,
  type Json,
  type LoadOptions,
  type NativePluginBundle,
  type OpCtx,
  type PluginBundle,
  type SourcePluginBundle,
} from "../src/index.ts";

function coreHost(): NativePluginBundle {
  return {
    manifest: {
      id: "core",
      version: "0.1.0",
      engineApi: "^0.1",
      zones: [
        { id: "deck", owner: "shared", keyed: false, cards: "none", count: "all" },
        { id: "hand", owner: "seat", keyed: false, cards: "owner", count: "all" },
      ],
      store: [{ id: "flag", scope: "shared", visibility: "all", initial: 0 }],
      ops: [
        { id: "draw", handler: "opDraw" },
        { id: "noop", handler: "opNoop" },
      ],
      actions: [{ id: "go", handler: "actGo" }],
      slots: [{ id: "core.calc", handler: "slotCalc" }],
      queries: [{ id: "core.power", handler: "qPower" }],
      setup: "setup",
    },
    cards: [{ id: "C1" }, { id: "C2" }],
    handlers: {
      setup(ctx: Ctx) {
        ctx.op("noop", {});
      },
      opDraw(ctx: OpCtx, input: { seat: string }) {
        const top = ctx.pile({ zone: "deck" }).cards.at(-1);
        if (top) ctx.move(top, { zone: "deck" }, { zone: "hand", seat: input.seat });
      },
      opNoop(ctx: OpCtx) {
        if (!ctx.pile({ zone: "deck" }).cards.includes("C1")) {
          ctx.spawn("C1", { zone: "deck" });
        }
      },
      actGo(ctx: Ctx, input: { seat: string }) {
        ctx.op("draw", { seat: input.seat });
      },
      slotCalc(_ctx: Ctx, input: { n: number }) {
        return input.n;
      },
      qPower(_ctx: Ctx, input: { n: number }) {
        return input.n;
      },
    },
  };
}

function expectLoadError(fn: () => unknown, reason: string, extra: Record<string, Json> = {}): void {
  try {
    fn();
    throw new Error(`Expected PLUGIN_LOAD (${reason})`);
  } catch (err) {
    expect(err).toBeInstanceOf(KernelError);
    const ke = err as KernelError;
    expect(ke.code).toBe("PLUGIN_LOAD");
    expect(ke.params.reason).toBe(reason);
    for (const [k, v] of Object.entries(extra)) {
      expect(ke.params[k]).toBe(v);
    }
  }
}

describe("Phase 5a — Host policy validation and SourcePluginBundle fail-closed stub", () => {
  test("rejects unknown plugin IDs, unknown option/policy/grant keys, wildcards, and invalid types fail-closed", () => {
    const core = coreHost();

    expectLoadError(() => loadRuleset([core], {}, { policy: { ghost: { trust: "sandboxed" } } }), "unknown_policy_plugin", {
      plugin: "ghost",
    });
    expectLoadError(() => loadRuleset([core], {}, { extra: true } as unknown as LoadOptions), "invalid_policy", {
      key: "extra",
    });
    expectLoadError(
      () => loadRuleset([core], {}, { policy: { core: { trust: "trusted", badKey: 1 } as never } }),
      "invalid_policy",
      { plugin: "core", key: "badKey" },
    );
    expectLoadError(
      () => loadRuleset([core], {}, { policy: { core: { trust: "root" as never } } }),
      "invalid_trust",
      { plugin: "core" },
    );
    expectLoadError(
      () => loadRuleset([core], {}, { policy: { core: { trust: "sandboxed", grants: { godMode: true } as never } } }),
      "unknown_grant_key",
      { plugin: "core", grant: "godMode" },
    );
    // Wildcards ("*") are strictly forbidden.
    expectLoadError(
      () => loadRuleset([core], {}, { policy: { core: { trust: "sandboxed", grants: { mutateZones: ["*"] } } } }),
      "invalid_grant",
      { plugin: "core", grant: "mutateZones" },
    );
    expectLoadError(
      () => loadRuleset([core], {}, { policy: { core: { trust: "sandboxed", grants: { legalFilter: "yes" as never } } } }),
      "invalid_grant",
      { plugin: "core", grant: "legalFilter" },
    );
    // Supplying grants without `trust: "sandboxed"` must fail closed (never silently run trusted).
    expectLoadError(
      () => loadRuleset([core], {}, { policy: { core: { grants: { finish: true } } } }),
      "grants_require_sandbox",
      { plugin: "core" },
    );
    expectLoadError(
      () => loadRuleset([core], {}, { policy: { core: { trust: "trusted", grants: { finish: true } } } }),
      "grants_require_sandbox",
      { plugin: "core" },
    );
  });

  test("SourcePluginBundle typechecks without casts and fails closed for trusted, sandboxed, empty, and ambiguous bundles", () => {
    const sourceBundle: SourcePluginBundle = {
      manifest: {
        id: "srcpack",
        version: "0.1.0",
        engineApi: "^0.1",
      },
      source: "export const handlers = {};",
    };

    // Default trust ("trusted") or explicit "trusted" fails closed with source_requires_sandbox.
    expectLoadError(() => loadRuleset([sourceBundle]), "source_requires_sandbox", { plugin: "srcpack" });
    expectLoadError(
      () => loadRuleset([sourceBundle], {}, { policy: { srcpack: { trust: "trusted" } } }),
      "source_requires_sandbox",
      { plugin: "srcpack" },
    );

    // Explicit "sandboxed" fails closed when no sandbox runtime is attached.
    expectLoadError(
      () => loadRuleset([sourceBundle], {}, { policy: { srcpack: { trust: "sandboxed" } } }),
      "sandbox_runtime_unavailable",
      { plugin: "srcpack" },
    );

    // Empty source fails closed with invalid_source.
    const emptySource: SourcePluginBundle = { ...sourceBundle, source: "" };
    expectLoadError(
      () => loadRuleset([emptySource], {}, { policy: { srcpack: { trust: "sandboxed" } } }),
      "invalid_source",
      { plugin: "srcpack" },
    );

    // Both source and handlers present fails closed with ambiguous_bundle.
    const both = { manifest: sourceBundle.manifest, source: "x", handlers: {} } as unknown as PluginBundle;
    expectLoadError(() => loadRuleset([both], {}, { policy: { srcpack: { trust: "sandboxed" } } }), "ambiguous_bundle", {
      plugin: "srcpack",
    });
  });
});

describe("Phase 5a — Load-time target-scoped default-deny grants for sandboxed plugins", () => {
  test("gates slot overrides, cross-plugin op/action interceptors, query modifiers, legalFilter, and visibility hooks", () => {
    const core = coreHost();

    // 1. Slot override
    const fanSlot: NativePluginBundle = {
      manifest: {
        id: "fan",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        overrides: [{ slot: "core.calc", handler: "h" }],
      },
      handlers: { h: () => 99 },
    };
    expectLoadError(
      () => loadRuleset([core, fanSlot], {}, { policy: { fan: { trust: "sandboxed" } } }),
      "missing_grant",
      { plugin: "fan", grant: "overrideSlots", target: "core.calc" },
    );
    expectLoadError(
      () => loadRuleset([core, fanSlot], {}, { policy: { fan: { trust: "sandboxed", grants: { overrideSlots: ["other.slot"] } } } }),
      "missing_grant",
      { plugin: "fan", grant: "overrideSlots", target: "core.calc" },
    );
    expect(() =>
      loadRuleset([core, fanSlot], {}, { policy: { fan: { trust: "sandboxed", grants: { overrideSlots: ["core.calc"] } } } }),
    ).not.toThrow();

    // 2. Cross-plugin op interceptor (+ optional absent target needs no grant; own op needs no grant)
    const fanOpInt: NativePluginBundle = {
      manifest: {
        id: "fan",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        ops: [{ id: "fanOp", handler: "h" }],
        interceptors: [
          { id: "fan.own", op: "fanOp", stage: "before", handler: "h" },
          { id: "fan.opt", op: "missingPartnerOp", stage: "after", handler: "h", optional: true },
          { id: "fan.cross", op: "draw", stage: "before", handler: "h" },
        ],
      },
      handlers: { h: () => null },
    };
    expectLoadError(
      () => loadRuleset([core, fanOpInt], {}, { policy: { fan: { trust: "sandboxed" } } }),
      "missing_grant",
      { plugin: "fan", grant: "interceptOps", target: "draw" },
    );
    expect(() =>
      loadRuleset([core, fanOpInt], {}, { policy: { fan: { trust: "sandboxed", grants: { interceptOps: ["draw"] } } } }),
    ).not.toThrow();

    // Optional absent target + own op alone need zero grants.
    const fanOwnAndOptOp: NativePluginBundle = {
      manifest: {
        id: "fan",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        ops: [{ id: "fanOp", handler: "h" }],
        interceptors: [
          { id: "fan.own", op: "fanOp", stage: "before", handler: "h" },
          { id: "fan.opt", op: "missingPartnerOp", stage: "after", handler: "h", optional: true },
        ],
      },
      handlers: { h: () => null },
    };
    expect(() => loadRuleset([core, fanOwnAndOptOp], {}, { policy: { fan: { trust: "sandboxed" } } })).not.toThrow();

    // 3. Cross-plugin action interceptor
    const fanActInt: NativePluginBundle = {
      manifest: {
        id: "fan",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        actionInterceptors: [{ id: "fan.ai", action: "go", stage: "before", handler: "h" }],
      },
      handlers: { h: () => null },
    };
    expectLoadError(
      () => loadRuleset([core, fanActInt], {}, { policy: { fan: { trust: "sandboxed" } } }),
      "missing_grant",
      { plugin: "fan", grant: "interceptActions", target: "go" },
    );
    expect(() =>
      loadRuleset([core, fanActInt], {}, { policy: { fan: { trust: "sandboxed", grants: { interceptActions: ["go"] } } } }),
    ).not.toThrow();

    // 4. Cross-plugin query modifier (+ own query & optional absent query need zero grants)
    const fanMod: NativePluginBundle = {
      manifest: {
        id: "fan",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        queries: [{ id: "fan.q", handler: "h" }],
        modifiers: [
          { id: "fan.ownMod", query: "fan.q", handler: "h" },
          { id: "fan.optMod", query: "absent.q", handler: "h", optional: true },
          { id: "fan.crossMod", query: "core.power", handler: "h" },
        ],
      },
      handlers: { h: () => 0 },
    };
    expectLoadError(
      () => loadRuleset([core, fanMod], {}, { policy: { fan: { trust: "sandboxed" } } }),
      "missing_grant",
      { plugin: "fan", grant: "modifyQueries", target: "core.power" },
    );
    expect(() =>
      loadRuleset([core, fanMod], {}, { policy: { fan: { trust: "sandboxed", grants: { modifyQueries: ["core.power"] } } } }),
    ).not.toThrow();

    // 5. legalFilter hook
    const fanFilter: NativePluginBundle = {
      manifest: {
        id: "fan",
        version: "0.1.0",
        engineApi: "^0.1",
        hooks: [{ id: "fan.lf", point: "legalFilter", handler: "h" }],
      },
      handlers: { h: (_ctx: Ctx, input: { actions: unknown[] }) => ({ actions: input.actions }) },
    };
    expectLoadError(
      () => loadRuleset([core, fanFilter], {}, { policy: { fan: { trust: "sandboxed" } } }),
      "missing_grant",
      { plugin: "fan", grant: "legalFilter" },
    );
    expect(() =>
      loadRuleset([core, fanFilter], {}, { policy: { fan: { trust: "sandboxed", grants: { legalFilter: true } } } }),
    ).not.toThrow();

    // 6. visibility hook: unscoped refused, own-zone allowed with 0 grants, cross-plugin zone requires grant
    const fanVisUnscoped: NativePluginBundle = {
      manifest: {
        id: "fan",
        version: "0.1.0",
        engineApi: "^0.1",
        hooks: [{ id: "fan.v", point: "visibility", handler: "h" }],
      },
      handlers: { h: () => null },
    };
    expectLoadError(
      () => loadRuleset([core, fanVisUnscoped], {}, { policy: { fan: { trust: "sandboxed" } } }),
      "missing_grant",
      { plugin: "fan", grant: "visibilityZones" },
    );

    const fanVisOwn: NativePluginBundle = {
      manifest: {
        id: "fan",
        version: "0.1.0",
        engineApi: "^0.1",
        zones: [{ id: "fanZone", owner: "shared", keyed: false, cards: "none", count: "all" }],
        hooks: [{ id: "fan.v", point: "visibility", handler: "h", zones: ["fanZone"] }],
      },
      handlers: { h: () => null },
    };
    expect(() => loadRuleset([core, fanVisOwn], {}, { policy: { fan: { trust: "sandboxed" } } })).not.toThrow();

    const fanVisCross: NativePluginBundle = {
      manifest: {
        id: "fan",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        zones: [{ id: "fanZone", owner: "shared", keyed: false, cards: "none", count: "all" }],
        hooks: [{ id: "fan.v", point: "visibility", handler: "h", zones: ["fanZone", "hand"] }],
      },
      handlers: { h: () => null },
    };
    expectLoadError(
      () => loadRuleset([core, fanVisCross], {}, { policy: { fan: { trust: "sandboxed" } } }),
      "missing_grant",
      { plugin: "fan", grant: "visibilityZones", target: "hand" },
    );
    expect(() =>
      loadRuleset([core, fanVisCross], {}, { policy: { fan: { trust: "sandboxed", grants: { visibilityZones: ["hand"] } } } }),
    ).not.toThrow();
  });
});

describe("Phase 5a — Runtime grants on cross-plugin zone mutations, finish(), and ruleset.hash", () => {
  function fanRuntimePlugin(): NativePluginBundle {
    return {
      manifest: {
        id: "fan",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        zones: [{ id: "fanZone", owner: "shared", keyed: false, cards: "all", count: "all" }],
        ops: [
          { id: "fanSpawn", handler: "opSpawn" },
          { id: "fanMove", handler: "opMove" },
          { id: "fanShuffle", handler: "opShuffle" },
          { id: "fanReveal", handler: "opReveal" },
          { id: "fanFinish", handler: "opFinish" },
        ],
        actions: [{ id: "fanRun", handler: "actRun", validate: "allow" }],
      },
      cards: [{ id: "F1" }],
      handlers: {
        allow: () => null,
        opSpawn(ctx: OpCtx, input: { card: string; zone: string; seat?: string }) {
          ctx.spawn(input.card, input.seat ? { zone: input.zone, seat: input.seat } : { zone: input.zone });
        },
        opMove(
          ctx: OpCtx,
          input: { card: string; fromZone: string; fromSeat?: string; toZone: string; toSeat?: string },
        ) {
          const from = input.fromSeat ? { zone: input.fromZone, seat: input.fromSeat } : { zone: input.fromZone };
          const to = input.toSeat ? { zone: input.toZone, seat: input.toSeat } : { zone: input.toZone };
          ctx.move(input.card, from, to);
        },
        opShuffle(ctx: OpCtx, input: { zone: string }) {
          ctx.shuffle({ zone: input.zone });
        },
        opReveal(ctx: OpCtx, input: { card: string; zone: string }) {
          ctx.reveal(input.card, { zone: input.zone }, "all");
        },
        opFinish(ctx: OpCtx, input: { winner: string }) {
          ctx.finish([input.winner], "fan_win");
        },
        actRun(ctx: Ctx, input: { op: string; payload: Record<string, unknown> }) {
          ctx.op(input.op, input.payload);
        },
      },
    };
  }

  test("gates cross-plugin spawn, move (both from.zone and to.zone), shuffle, reveal, and finish()", () => {
    const core = coreHost();
    const fan = fanRuntimePlugin();

    // Zero grants: own-zone spawn/shuffle/reveal succeed; cross-plugin mutations and finish fail.
    const rsNone = loadRuleset([core, fan], {}, { policy: { fan: { trust: "sandboxed" } } });
    let match = startMatch(rsNone, { matchId: "m-rt1", seats: ["ann", "bob"], seed: 1 }).match;

    const ownSpawn = submit(rsNone, match, { type: "fanRun", seat: "ann", op: "fanSpawn", payload: { card: "F1", zone: "fanZone" } });
    expect(ownSpawn.outcome.status).toBe("committed");
    match = ownSpawn.match;

    const crossSpawn = submit(rsNone, match, { type: "fanRun", seat: "ann", op: "fanSpawn", payload: { card: "C2", zone: "deck" } });
    expect(crossSpawn.outcome.status).toBe("voided");
    if (crossSpawn.outcome.status === "voided") {
      expect(crossSpawn.outcome.error.code).toBe("OP_NOT_ALLOWED");
      expect(crossSpawn.outcome.error.params).toEqual({
        reason: "missing_grant",
        plugin: "fan",
        grant: "mutateZones",
        zone: "deck",
        primitive: "spawn",
      });
    }

    const crossShuffle = submit(rsNone, match, { type: "fanRun", seat: "ann", op: "fanShuffle", payload: { zone: "deck" } });
    expect(crossShuffle.outcome.status).toBe("voided");
    if (crossShuffle.outcome.status === "voided") {
      expect(crossShuffle.outcome.error.code).toBe("OP_NOT_ALLOWED");
      expect(crossShuffle.outcome.error.params.primitive).toBe("shuffle");
    }

    const crossReveal = submit(rsNone, match, {
      type: "fanRun",
      seat: "ann",
      op: "fanReveal",
      payload: { card: "C1", zone: "deck" },
    });
    expect(crossReveal.outcome.status).toBe("voided");
    if (crossReveal.outcome.status === "voided") {
      expect(crossReveal.outcome.error.code).toBe("OP_NOT_ALLOWED");
      expect(crossReveal.outcome.error.params.primitive).toBe("reveal");
    }

    const crossFinish = submit(rsNone, match, { type: "fanRun", seat: "ann", op: "fanFinish", payload: { winner: "ann" } });
    expect(crossFinish.outcome.status).toBe("voided");
    if (crossFinish.outcome.status === "voided") {
      expect(crossFinish.outcome.error.code).toBe("OP_NOT_ALLOWED");
      expect(crossFinish.outcome.error.params).toEqual({
        reason: "missing_grant",
        plugin: "fan",
        grant: "finish",
        primitive: "finish",
      });
    }

    // Move checks BOTH from.zone AND to.zone: grant only `deck` -> deck -> hand must still fail on `hand`!
    const rsDeckOnly = loadRuleset(
      [core, fan],
      {},
      { policy: { fan: { trust: "sandboxed", grants: { mutateZones: ["deck"] } } } },
    );
    const mDeck = startMatch(rsDeckOnly, { matchId: "m-rt2", seats: ["ann", "bob"], seed: 1 }).match;

    const moveDeckToHandBlocked = submit(rsDeckOnly, mDeck, {
      type: "fanRun",
      seat: "ann",
      op: "fanMove",
      payload: { card: "C1", fromZone: "deck", toZone: "hand", toSeat: "ann" },
    });
    expect(moveDeckToHandBlocked.outcome.status).toBe("voided");
    if (moveDeckToHandBlocked.outcome.status === "voided") {
      expect(moveDeckToHandBlocked.outcome.error.code).toBe("OP_NOT_ALLOWED");
      expect(moveDeckToHandBlocked.outcome.error.params.zone).toBe("hand");
    }

    // deck -> fanZone succeeds with only `deck` granted.
    const moveDeckToOwn = submit(rsDeckOnly, mDeck, {
      type: "fanRun",
      seat: "ann",
      op: "fanMove",
      payload: { card: "C1", fromZone: "deck", toZone: "fanZone" },
    });
    expect(moveDeckToOwn.outcome.status).toBe("committed");

    // Grant both `deck` and `hand` plus `finish`: all mutations and finish succeed.
    const rsAll = loadRuleset(
      [core, fan],
      {},
      { policy: { fan: { trust: "sandboxed", grants: { mutateZones: ["deck", "hand"], finish: true } } } },
    );
    let mAll = startMatch(rsAll, { matchId: "m-rt3", seats: ["ann", "bob"], seed: 1 }).match;
    const s1 = submit(rsAll, mAll, { type: "fanRun", seat: "ann", op: "fanShuffle", payload: { zone: "deck" } });
    expect(s1.outcome.status).toBe("committed");
    mAll = s1.match;
    const s2 = submit(rsAll, mAll, { type: "fanRun", seat: "ann", op: "fanReveal", payload: { card: "C1", zone: "deck" } });
    expect(s2.outcome.status).toBe("committed");
    mAll = s2.match;
    const s3 = submit(rsAll, mAll, {
      type: "fanRun",
      seat: "ann",
      op: "fanMove",
      payload: { card: "C1", fromZone: "deck", toZone: "hand", toSeat: "ann" },
    });
    expect(s3.outcome.status).toBe("committed");
    mAll = s3.match;
    const s4 = submit(rsAll, mAll, { type: "fanRun", seat: "ann", op: "fanFinish", payload: { winner: "ann" } });
    expect(s4.outcome.status).toBe("committed");
    expect(s4.match.committed.status).toEqual({ finished: true, winners: ["ann"], reason: "fan_win" });
  });

  test("trust tier and canonicalized grants fold deterministically into ruleset.hash", () => {
    const core = coreHost();
    const fan = fanRuntimePlugin();

    const hTrusted = loadRuleset([core, fan]).hash;
    const hSandboxed = loadRuleset([core, fan], {}, { policy: { fan: { trust: "sandboxed" } } }).hash;
    const hGrantA = loadRuleset(
      [core, fan],
      {},
      { policy: { fan: { trust: "sandboxed", grants: { mutateZones: ["hand", "deck"] } } } },
    ).hash;
    const hGrantB = loadRuleset(
      [core, fan],
      {},
      { policy: { fan: { trust: "sandboxed", grants: { mutateZones: ["deck", "hand", "deck"] } } } },
    ).hash;
    const hGrantFinish = loadRuleset(
      [core, fan],
      {},
      { policy: { fan: { trust: "sandboxed", grants: { mutateZones: ["deck", "hand"], finish: true } } } },
    ).hash;

    expect(hSandboxed).not.toBe(hTrusted);
    expect(hGrantA).not.toBe(hSandboxed);
    expect(hGrantA).toBe(hGrantB); // order & duplicate insensitive canonicalization
    expect(hGrantFinish).not.toBe(hGrantA);
  });
});
