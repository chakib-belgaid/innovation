import { describe, expect, test } from "bun:test";
import {
  answer,
  canonicalJson,
  chacha20Block,
  cloneData,
  KernelError,
  loadRuleset,
  matchLegal,
  nextInt,
  nextUint32,
  project,
  redactEvent,
  reopen,
  seedToState,
  startMatch,
  submit,
  validateAction,
  type Ctx,
  type Json,
  type NativePluginBundle,
  type OpCtx,
  type PluginBundle,
} from "../src/index.ts";

describe("ChaCha20 CSPRNG and unbiased nextInt", () => {
  test("matches RFC 8439 section 2.3.2 block test vector", () => {
    const key = [
      0x03020100, 0x07060504, 0x0b0a0908, 0x0f0e0d0c,
      0x13121110, 0x17161514, 0x1b1a1918, 0x1f1e1d1c,
    ];
    const block = chacha20Block(key, 1, [0x09000000, 0x4a000000, 0x00000000]);
    expect(Array.from(block)).toEqual([
      0xe4e7f110, 0x15593bd1, 0x1fdd0f50, 0xc47120a3,
      0xc7f4d1c7, 0x0368c033, 0x9aaa2204, 0x4e6cd4c3,
      0x466482d2, 0x09aa9f07, 0x05d7c214, 0xa2028bd9,
      0xd19c12b5, 0xb94e16de, 0xe883d0cb, 0x4e3c50a2,
    ]);
  });

  test("seedToState produces a 256-bit key and advances deterministically across block boundaries", () => {
    const s0 = seedToState("secret-server-seed");
    expect(s0.key).toHaveLength(8);
    expect(s0.counter).toBe(0);
    expect(seedToState("secret-server-seed")).toEqual(s0);
    expect(seedToState("secret-server-seed-2").key).not.toEqual(s0.key);

    let cur = s0;
    const values: number[] = [];
    for (let i = 0; i < 40; i++) {
      const step = nextUint32(cur);
      values.push(step.value);
      cur = step.nextState;
    }
    expect(cur.counter).toBe(40);
    // Block 0, 1, 2 words must match chacha20Block directly
    expect(values.slice(0, 16)).toEqual(Array.from(chacha20Block(s0.key, 0)));
    expect(values.slice(16, 32)).toEqual(Array.from(chacha20Block(s0.key, 1)));
    expect(values.slice(32, 40)).toEqual(Array.from(chacha20Block(s0.key, 2)).slice(0, 8));
  });

  test("nextInt uses rejection sampling and rejects maxExclusive > 2^32", () => {
    const s0 = seedToState("rejection-check");
    expect(() => nextInt(s0, 0)).toThrow(RangeError);
    expect(() => nextInt(s0, -3)).toThrow(RangeError);
    expect(() => nextInt(s0, 0x1_0000_0001)).toThrow(RangeError);
    expect(() => nextInt(s0, 1.5)).toThrow(RangeError);

    // Find a counter whose raw uint32 word falls in the rejected tail for maxExclusive = 3_000_000_000.
    const maxExclusive = 3_000_000_000;
    const limit = 0x1_0000_0000 - (0x1_0000_0000 % maxExclusive); // 3_000_000_000
    let probe = s0;
    let rejectedAt: typeof s0 | null = null;
    for (let i = 0; i < 200; i++) {
      const w = nextUint32(probe);
      if (w.value >= limit) {
        rejectedAt = probe;
        break;
      }
      probe = w.nextState;
    }
    expect(rejectedAt).not.toBeNull();
    const res = nextInt(rejectedAt!, maxExclusive);
    // Must have consumed at least 2 uint32 words because the first was in the bias tail.
    expect(res.nextState.counter - rejectedAt!.counter).toBeGreaterThanOrEqual(2);
    expect(res.value).toBeGreaterThanOrEqual(0);
    expect(res.value).toBeLessThan(maxExclusive);
  });

  test("randomInt primitive rejects maxExclusive > 2^32 as INVALID_ARGUMENT", () => {
    const bundle: PluginBundle = {
      manifest: {
        id: "rngtest",
        version: "0.1.0",
        engineApi: "^0.1",
        ops: [{ id: "roll", handler: "opRoll" }],
        actions: [{ id: "go", handler: "actGo", validate: "allow" }],
      },
      handlers: {
        allow: () => null,
        opRoll: (ctx: OpCtx) => ctx.randomInt(0x1_0000_0001),
        actGo: (ctx: Ctx) => ctx.op("roll"),
      },
    };
    const rs = loadRuleset([bundle]);
    const { match } = startMatch(rs, { matchId: "m1", seats: ["a", "b"], seed: "s" });
    const step = submit(rs, match, { type: "go", seat: "a" });
    expect(step.outcome.status).not.toBe("committed");
    if (step.outcome.status === "rejected" || step.outcome.status === "voided") {
      expect(step.outcome.error).toMatchObject({
        kind: "kernel",
        code: "INVALID_ARGUMENT",
        params: { primitive: "randomInt", arg: "maxExclusive" },
      });
    }
  });
});

describe("DAG node-count cap in cloneData and canonicalJson", () => {
  function makeDag(levels: number): unknown {
    let node: unknown = { leaf: 1 };
    for (let i = 0; i < levels; i++) {
      node = { l: node, r: node };
    }
    return node;
  }

  test("cloneData rejects a 30-level shared-reference DAG with DATA_BOUNDARY too_large", () => {
    const dag = makeDag(30);
    try {
      cloneData(dag, "dag_test");
      throw new Error("expected DATA_BOUNDARY");
    } catch (err) {
      expect(err).toBeInstanceOf(KernelError);
      expect((err as KernelError).code).toBe("DATA_BOUNDARY");
      expect((err as KernelError).params).toEqual({ where: "dag_test", reason: "too_large" });
    }
  });

  test("canonicalJson rejects a 30-level shared-reference DAG with DATA_BOUNDARY too_large and cycles with too_deep", () => {
    const dag = makeDag(30);
    try {
      canonicalJson(dag);
      throw new Error("expected DATA_BOUNDARY");
    } catch (err) {
      expect(err).toBeInstanceOf(KernelError);
      expect((err as KernelError).code).toBe("DATA_BOUNDARY");
      expect((err as KernelError).params).toEqual({ where: "canonicalJson", reason: "too_large" });
    }

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    try {
      canonicalJson(cyclic);
      throw new Error("expected DATA_BOUNDARY");
    } catch (err) {
      expect(err).toBeInstanceOf(KernelError);
      expect((err as KernelError).code).toBe("DATA_BOUNDARY");
      expect((err as KernelError).params).toEqual({ where: "canonicalJson", reason: "too_deep" });
    }
  });
});

describe("RedactedEvent omits raw KernelState.eventSeq", () => {
  test("no visible RedactedEvent carries seq, preventing hidden-event count inference", () => {
    const bundle: PluginBundle = {
      manifest: {
        id: "seqtest",
        version: "0.1.0",
        engineApi: "^0.1",
        zones: [
          {
            id: "pub",
            owner: "shared",
            keyed: false,
            cards: "all",
            count: "all",
            attrs: { tag: { initial: "none", visibility: "all" } },
          },
          { id: "hidden", owner: "shared", keyed: false, cards: "none", count: "none" },
        ],
        store: [
          { id: "pubFlag", scope: "shared", visibility: "all", initial: 0 },
          { id: "secFlag", scope: "shared", visibility: "none", initial: 0 },
        ],
        ops: [{ id: "act", handler: "opAct" }],
        actions: [{ id: "go", handler: "actGo", validate: "allow" }],
      },
      cards: [{ id: "C1" }, { id: "C2" }],
      handlers: {
        allow: () => null,
        opAct: (ctx: OpCtx) => {
          ctx.spawn("C1", { zone: "hidden" });
          ctx.setStore("secFlag", 1);
          ctx.setStore("secFlag", 2);
          ctx.spawn("C2", { zone: "pub" });
          ctx.setAttr({ zone: "pub" }, "tag", "x");
          ctx.setStore("pubFlag", 1);
          ctx.reveal("C2", { zone: "pub" }, "all");
          ctx.shuffle({ zone: "pub" });
          ctx.finish(["a"], "done");
        },
        actGo: (ctx: Ctx) => ctx.op("act"),
      },
    };
    const rs = loadRuleset([bundle]);
    const { match } = startMatch(rs, { matchId: "m1", seats: ["a", "b"], seed: "s" });
    const step = submit(rs, match, { type: "go", seat: "a" });
    expect(step.outcome.status).toBe("committed");
    if (step.outcome.status !== "committed") throw new Error("expected committed");

    const redacted = step.outcome.events
      .map((e) => redactEvent(e, "b"))
      .filter((e): e is NonNullable<typeof e> => e !== null);
    expect(redacted.map((e) => e.type)).toEqual(["move", "attr", "store", "reveal", "shuffle", "finish"]);
    for (const ev of redacted) {
      expect("seq" in ev).toBe(false);
    }
  });
});

describe("eventsAtChoice closes extra-event NONDETERMINISM hole before a recorded choice", () => {
  test("emitting extra events before a previously recorded choice trips NONDETERMINISM (choice_events)", () => {
    let calls = 0;
    const bundle: PluginBundle = {
      manifest: {
        id: "nondet",
        version: "0.1.0",
        engineApi: "^0.1",
        store: [{ id: "log", scope: "shared", visibility: "all", initial: 0 }],
        ops: [{ id: "mark", handler: "opMark" }],
        actions: [{ id: "go", handler: "actGo", validate: "allow" }],
      },
      handlers: {
        allow: () => null,
        opMark: (ctx: OpCtx, args: { v: number }) => ctx.setStore("log", args.v),
        actGo: (ctx: Ctx, action: { seat: string }) => {
          calls++;
          ctx.op("mark", { v: 1 });
          if (calls > 1) {
            // Nondeterministic extra op+store event emitted BEFORE the recorded choice C0.
            ctx.op("mark", { v: 999 });
          }
          ctx.choose({ seat: action.seat, prompt: "nondet.pick", options: [{ id: "x" }], min: 1, max: 1 });
        },
      },
    };
    const rs = loadRuleset([bundle]);
    const { match } = startMatch(rs, { matchId: "m1", seats: ["a", "b"], seed: "s" });
    const opened = submit(rs, match, { type: "go", seat: "a" });
    expect(opened.outcome.status).toBe("pending");
    expect(opened.match.open?.eventsAtChoice).toEqual([opened.match.open!.preview.length]);

    const res = answer(rs, opened.match, "a", ["x"]);
    expect(res.outcome.status).toBe("voided");
    if (res.outcome.status === "voided") {
      expect(res.outcome.error.code).toBe("NONDETERMINISM");
      expect(res.outcome.error.params).toMatchObject({ at: "choice_events", index: 0, plugin: "nondet" });
    }
  });
});

describe("resolve() enforces legalFilter, disallows action cancel, enforces budgets.calls, and separates faults from rejections", () => {
  test("resolve() rejects actions gated out by legalFilter identically to validateAction()", () => {
    const core: PluginBundle = {
      manifest: {
        id: "core",
        version: "0.1.0",
        engineApi: "^0.1",
        store: [{ id: "forced", scope: "shared", visibility: "all", initial: true }],
        ops: [{ id: "clear", handler: "opClear" }],
        actions: [
          { id: "draw", handler: "actDraw", validate: "valDraw" },
          { id: "showcase", handler: "actShowcase" },
        ],
        legal: "legal",
        hooks: [{ id: "core.gate", point: "legalFilter", handler: "gate" }],
      },
      handlers: {
        opClear: (ctx: OpCtx) => ctx.setStore("forced", false),
        valDraw: () => null,
        actDraw: () => null,
        actShowcase: (ctx: Ctx) => ctx.op("clear"),
        legal: (_ctx: Ctx, { seat }: { seat: string }) => [
          { type: "draw", seat },
          { type: "showcase", seat },
        ],
        gate: (ctx: Ctx, input: { seat: string; actions: Array<{ type: string }> }) => {
          if (ctx.store<boolean>("forced")) {
            return { actions: input.actions.filter((a) => a.type === "showcase") };
          }
          return { actions: input.actions };
        },
      },
    };
    const rs = loadRuleset([core]);
    const { match } = startMatch(rs, { matchId: "m1", seats: ["a", "b"], seed: "s" });

    // Both validateAction and submit reject draw while showcase is mandatory.
    expect(validateAction(rs, match, { type: "draw", seat: "a" })).toMatchObject({
      ok: false,
      error: { code: "INVALID_ACTION", params: { reason: "gated_by_legal_filter" } },
    });
    const blocked = submit(rs, match, { type: "draw", seat: "a" });
    expect(blocked.outcome).toEqual({
      status: "rejected",
      error: { kind: "kernel", code: "INVALID_ACTION", params: { reason: "gated_by_legal_filter" } },
    });

    // Showcase succeeds, clears the gate, and then draw commits.
    const shown = submit(rs, match, { type: "showcase", seat: "a" });
    expect(shown.outcome.status).toBe("committed");
    const drawn = submit(rs, shown.match, { type: "draw", seat: "a" });
    expect(drawn.outcome.status).toBe("committed");
  });

  test("validateAction and resolve agree on legalFilter precedence and catch nondeterministic legalFilter flips on answer()", () => {
    let flip = false;
    const bundle: PluginBundle = {
      manifest: {
        id: "gateorder",
        version: "0.1.0",
        engineApi: "^0.1",
        store: [{ id: "locked", scope: "shared", visibility: "all", initial: true }],
        actions: [{ id: "play", handler: "actPlay", validate: "valPlay" }],
        legal: "legal",
        hooks: [{ id: "gateorder.gate", point: "legalFilter", handler: "gate" }],
      },
      handlers: {
        legal: (_ctx: Ctx, { seat }: { seat: string }) => [{ type: "play", seat }],
        gate: (ctx: Ctx, input: { actions: Array<{ type: string }> }) => {
          if (flip || ctx.store<boolean>("locked")) return { actions: [] };
          return { actions: input.actions };
        },
        valPlay: (ctx: Ctx, action: { bad?: boolean }) => {
          if (action.bad) ctx.reject("BAD_PARAM");
        },
        actPlay: (ctx: Ctx, action: { seat: string; bad?: boolean }) => {
          if (action.bad) ctx.reject("BAD_PARAM");
          ctx.choose({ seat: action.seat, prompt: "gateorder.pick", options: [{ id: "ok" }], min: 1, max: 1 });
        },
      },
    };
    const rs = loadRuleset([bundle]);
    const { match } = startMatch(rs, { matchId: "m1", seats: ["a", "b"], seed: "s" });

    // Action fails both legalFilter and validator -> both validateAction and submit report gated_by_legal_filter.
    const v = validateAction(rs, match, { type: "play", seat: "a", bad: true });
    const s = submit(rs, match, { type: "play", seat: "a", bad: true });
    expect(v).toEqual({
      ok: false,
      error: { kind: "kernel", code: "INVALID_ACTION", params: { reason: "gated_by_legal_filter" } },
    });
    expect(s.outcome).toEqual({
      status: "rejected",
      error: { kind: "kernel", code: "INVALID_ACTION", params: { reason: "gated_by_legal_filter" } },
    });

    // Unlock, submit to open a choice, then flip legalFilter nondeterministically before answer().
    const unlocked = structuredClone(match.committed);
    unlocked.store.locked = false;
    const opened = submit(rs, { committed: unlocked, open: null }, { type: "play", seat: "a" });
    expect(opened.outcome.status).toBe("pending");
    flip = true;
    const ans = answer(rs, opened.match, "a", ["ok"]);
    expect(ans.outcome.status).toBe("voided");
    if (ans.outcome.status === "voided") {
      expect(ans.outcome.error).toEqual({
        kind: "kernel",
        code: "NONDETERMINISM",
        params: { at: "legal_filter" },
      });
    }
  });

  test("actionInterceptors.instead returning cancel fails with INVALID_INTERCEPTOR_RESULT in submit and validateAction", () => {
    const core: PluginBundle = {
      manifest: {
        id: "core",
        version: "0.1.0",
        engineApi: "^0.1",
        actions: [{ id: "draw", handler: "actDraw", validate: "valDraw" }],
      },
      handlers: {
        valDraw: () => null,
        actDraw: () => null,
      },
    };
    const ext: PluginBundle = {
      manifest: {
        id: "ext",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["core"],
        actionInterceptors: [
          { id: "ext.cancelDraw", action: "draw", stage: "instead", handler: "hCancel", validate: "hCancel" },
        ],
      },
      handlers: {
        hCancel: () => ({ action: "cancel" }),
      },
    };
    const rs = loadRuleset([core, ext]);
    const { match } = startMatch(rs, { matchId: "m1", seats: ["a", "b"], seed: "s" });

    const v = validateAction(rs, match, { type: "draw", seat: "a" });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.error.code).toBe("INVALID_INTERCEPTOR_RESULT");

    const s = submit(rs, match, { type: "draw", seat: "a" });
    expect(s.outcome.status).toBe("voided");
    if (s.outcome.status === "voided") {
      expect(s.outcome.error.code).toBe("INVALID_INTERCEPTOR_RESULT");
      expect(s.outcome.notices).toEqual([{ type: "resolution_voided", error: s.outcome.error }]);
    }
    expect(s.match.committed.version).toBe(0);
  });

  test("budgets.calls stops flat query/handler loops that consume zero ops", () => {
    const bundle: PluginBundle = {
      manifest: {
        id: "looper",
        version: "0.1.0",
        engineApi: "^0.1",
        queries: [{ id: "looper.one", handler: "qOne" }],
        actions: [{ id: "spin", handler: "actSpin", validate: "allow" }],
      },
      handlers: {
        allow: () => null,
        qOne: () => 1,
        actSpin: (ctx: Ctx) => {
          let sum = 0;
          for (let i = 0; i < 100; i++) sum += ctx.query<number>("looper.one", null);
          return sum;
        },
      },
    };
    const rs = loadRuleset([bundle]);
    const { match } = startMatch(rs, { matchId: "m1", seats: ["a", "b"], seed: "s" });

    const s = submit(rs, match, { type: "spin", seat: "a" }, { budgets: { calls: 10 } });
    expect(s.outcome.status).toBe("voided");
    if (s.outcome.status === "voided") {
      expect(s.outcome.error).toEqual({
        kind: "kernel",
        code: "BUDGET_EXCEEDED",
        params: { budget: "calls" },
      });
      expect(s.outcome.notices).toEqual([{ type: "resolution_voided", error: s.outcome.error }]);
    }
  });

  test("submit separates rule rejections (rejected, no notice) from plugin faults (voided + resolution_voided notice)", () => {
    const bundle: PluginBundle = {
      manifest: {
        id: "sep",
        version: "0.1.0",
        engineApi: "^0.1",
        actions: [
          { id: "ruleFail", handler: "actRuleFail", validate: "allow" },
          { id: "bugFail", handler: "actBugFail", validate: "allow" },
        ],
      },
      handlers: {
        allow: () => null,
        actRuleFail: (ctx: Ctx) => ctx.reject("NOT_YOUR_TURN"),
        actBugFail: () => {
          throw new Error("internal crash");
        },
      },
    };
    const rs = loadRuleset([bundle]);
    const { match } = startMatch(rs, { matchId: "m1", seats: ["a", "b"], seed: "s" });

    const ruleStep = submit(rs, match, { type: "ruleFail", seat: "a" });
    expect(ruleStep.outcome).toEqual({
      status: "rejected",
      error: { kind: "rule", code: "NOT_YOUR_TURN", plugin: "sep", params: {} },
    });

    const bugStep = submit(rs, match, { type: "bugFail", seat: "a" });
    expect(bugStep.outcome.status).toBe("voided");
    if (bugStep.outcome.status === "voided") {
      expect(bugStep.outcome.error).toEqual({
        kind: "kernel",
        code: "HANDLER_ERROR",
        params: { plugin: "sep", handler: "actBugFail", reason: "threw" },
      });
      expect(bugStep.outcome.notices).toEqual([{ type: "resolution_voided", error: bugStep.outcome.error }]);
    }
  });
});

describe("strict loadRuleset() manifest and handler validation", () => {
  function expectLoadError(fn: () => unknown, expected: Record<string, unknown>): void {
    try {
      fn();
      throw new Error(`expected PLUGIN_LOAD ${JSON.stringify(expected)}`);
    } catch (err) {
      expect(err).toBeInstanceOf(KernelError);
      const ke = err as KernelError;
      expect(ke.code).toBe("PLUGIN_LOAD");
      expect(ke.params).toMatchObject(expected);
    }
  }

  const baseManifest = { id: "p", version: "0.1.0", engineApi: "^0.1" };

  test("rejects non-array / non-object manifest sections with PLUGIN_LOAD instead of TypeError", () => {
    for (const [field, badValue] of [
      ["zones", "not-an-array"],
      ["zones", [null]],
      ["store", 42],
      ["store", ["bad"]],
      ["ops", {}],
      ["ops", [123]],
      ["actions", "x"],
      ["actions", [null]],
      ["queries", true],
      ["queries", [[]]],
      ["requires", "base"],
      ["requires", [123]],
    ] as const) {
      expectLoadError(
        () => loadRuleset([{ manifest: { ...baseManifest, [field]: badValue } as never, handlers: {} }]),
        { reason: "invalid_manifest", plugin: "p", field },
      );
    }
    expectLoadError(() => loadRuleset([null as never]), { reason: "invalid_bundle" });
    expectLoadError(() => loadRuleset([{ manifest: null as never, handlers: {} }]), { reason: "invalid_manifest" });
    expectLoadError(
      () => loadRuleset([{ manifest: baseManifest as never, handlers: {} , cards: "bad" as never }]),
      { reason: "invalid_cards", plugin: "p" },
    );
    expectLoadError(
      () => loadRuleset([{ manifest: baseManifest as never, handlers: {}, cards: [null as never] }]),
      { reason: "invalid_card_id", plugin: "p" },
    );
  });

  test("rejects invalid zone/store enums, booleans, attrs, and manifest.version", () => {
    expectLoadError(
      () => loadRuleset([{ manifest: { ...baseManifest, version: "" } as never, handlers: {} }]),
      { reason: "invalid_manifest", plugin: "p", field: "version" },
    );
    expectLoadError(
      () => loadRuleset([{ manifest: { ...baseManifest, version: 1 } as never, handlers: {} }]),
      { reason: "invalid_manifest", plugin: "p", field: "version" },
    );

    const validZone = { id: "z", owner: "seat", keyed: false, cards: "owner", count: "all" };
    for (const patch of [
      { owner: "foo" },
      { keyed: "false" },
      { cards: "everyone" },
      { count: "public" },
      { attrs: "bad" },
      { attrs: { a: { visibility: "bogus", initial: 0 } } },
      { attrs: { a: { visibility: "all" } } },
      { attrs: { "bad key": { visibility: "all", initial: 0 } } },
    ]) {
      expectLoadError(
        () => loadRuleset([{ manifest: { ...baseManifest, zones: [{ ...validZone, ...patch }] } as never, handlers: {} }]),
        { reason: "invalid_manifest", plugin: "p", field: "zones" },
      );
    }

    const validStore = { id: "s", scope: "shared", visibility: "all", initial: 0 };
    for (const patch of [
      { scope: "global" },
      { visibility: "everyone" },
      { initial: undefined },
    ]) {
      expectLoadError(
        () => loadRuleset([{ manifest: { ...baseManifest, store: [{ ...validStore, ...patch }] } as never, handlers: {} }]),
        { reason: "invalid_manifest", plugin: "p", field: "store" },
      );
    }
  });

  test("rejects undefined handler names and non-function handler values at load time", () => {
    for (const field of ["ops", "actions", "queries"] as const) {
      expectLoadError(
        () => loadRuleset([{ manifest: { ...baseManifest, [field]: [{ id: "x" }] } as never, handlers: {} }]),
        { reason: "invalid_manifest", plugin: "p", field },
      );
    }
    expectLoadError(
      () => loadRuleset([{ manifest: { ...baseManifest, setup: 42 } as never, handlers: {} }]),
      { reason: "invalid_manifest", plugin: "p", field: "setup" },
    );
    expectLoadError(
      () => loadRuleset([{ manifest: { ...baseManifest, legal: 42 } as never, handlers: {} }]),
      { reason: "invalid_manifest", plugin: "p", field: "legal" },
    );
    expectLoadError(
      () => loadRuleset([{ manifest: baseManifest as never, handlers: null as never }]),
      { reason: "invalid_handlers", plugin: "p" },
    );
    expectLoadError(
      () =>
        loadRuleset([
          {
            manifest: { ...baseManifest, actions: [{ id: "go", handler: "actGo" }] } as never,
            handlers: { actGo: "not_a_function" as never },
          },
        ]),
      { reason: "invalid_handler", plugin: "p", handler: "actGo" },
    );
  });
});

describe("Phase 4 kernel hardening", () => {
  test("OpCtx.spawn() evaluates visibility hooks post-mutation and OpCtx.move() evaluates fromAud pre-mutation and toAud post-mutation", () => {
    // Visibility hook makes a pile visible to everyone ONLY while it contains card "C_PUB".
    const bundle: PluginBundle = {
      manifest: {
        id: "vis",
        version: "0.1.0",
        engineApi: "^0.1",
        zones: [
          { id: "a", owner: "shared", keyed: false, cards: "none", count: "none" },
          { id: "b", owner: "shared", keyed: false, cards: "none", count: "none" },
        ],
        ops: [
          { id: "spawnIt", handler: "opSpawn" },
          { id: "moveIt", handler: "opMove" },
        ],
        actions: [
          { id: "doSpawn", handler: "actSpawn", validate: "allow" },
          { id: "doMove", handler: "actMove", validate: "allow" },
        ],
        hooks: [{ id: "vis.revealSpecial", point: "visibility", handler: "hVis", zones: ["a", "b"] }],
      },
      cards: [{ id: "C_PUB" }, { id: "C_SEC" }],
      handlers: {
        allow: () => null,
        hVis: (ctx: Ctx, input: { zone: string }) => {
          const snap = ctx.pile({ zone: input.zone });
          return snap.cards.includes("C_PUB") ? { cards: true, count: true } : null;
        },
        opSpawn: (ctx: OpCtx, args: { card: string; zone: string }) => {
          ctx.spawn(args.card, { zone: args.zone });
          return null;
        },
        opMove: (ctx: OpCtx, args: { card: string; from: string; to: string }) => {
          ctx.move(args.card, { zone: args.from }, { zone: args.to });
          return null;
        },
        actSpawn: (ctx: Ctx, action: { card: string; zone: string }) => {
          ctx.op("spawnIt", { card: action.card, zone: action.zone });
          return null;
        },
        actMove: (ctx: Ctx, action: { card: string; from: string; to: string }) => {
          ctx.op("moveIt", { card: action.card, from: action.from, to: action.to });
          return null;
        },
      },
    };
    const rs = loadRuleset([bundle]);
    let { match } = startMatch(rs, { matchId: "m-vis", seats: ["alice", "bob"], seed: "s1" });

    // Spawning C_PUB into hidden zone "a": post-mutation visibility sees C_PUB in "a", so the move event is visible!
    const s1 = submit(rs, match, { type: "doSpawn", seat: "alice", card: "C_PUB", zone: "a" });
    expect(s1.outcome.status).toBe("committed");
    if (s1.outcome.status !== "committed") throw new Error("expected committed");
    const spawnRedacted = s1.outcome.newEvents.map((e) => redactEvent(e, "bob")).filter(Boolean);
    expect(spawnRedacted).toHaveLength(1);
    expect(spawnRedacted[0]).toMatchObject({ type: "move", card: "C_PUB", from: null, to: { zone: "a" } });
    match = s1.match;

    // Moving C_PUB from "a" to "b":
    // - fromAud evaluated pre-mutation sees C_PUB still in "a" -> fromKnownTo includes everyone.
    // - toAud evaluated post-mutation sees C_PUB now in "b" -> toKnownTo includes everyone.
    const s2 = submit(rs, match, { type: "doMove", seat: "alice", card: "C_PUB", from: "a", to: "b" });
    expect(s2.outcome.status).toBe("committed");
    if (s2.outcome.status !== "committed") throw new Error("expected committed");
    const moveRedacted = s2.outcome.newEvents.map((e) => redactEvent(e, "bob")).filter(Boolean);
    expect(moveRedacted).toHaveLength(1);
    expect(moveRedacted[0]).toMatchObject({
      type: "move",
      card: "C_PUB",
      from: { zone: "a" },
      to: { zone: "b" },
    });
    match = s2.match;

    // Moving C_SEC into "a" (without C_PUB): remains completely hidden from Bob.
    const s3 = submit(rs, match, { type: "doSpawn", seat: "alice", card: "C_SEC", zone: "a" });
    expect(s3.outcome.status).toBe("committed");
    if (s3.outcome.status !== "committed") throw new Error("expected committed");
    const hiddenRedacted = s3.outcome.newEvents.map((e) => redactEvent(e, "bob")).filter(Boolean);
    expect(hiddenRedacted).toEqual([]);
  });

  test("backInfo + count: 'none' hides view.backs until dynamic visibility enables count, and redactEvent gates fromBack/toBack on seeFrom/seeTo", () => {
    const bundle: PluginBundle = {
      manifest: {
        id: "bk",
        version: "0.1.0",
        engineApi: "^0.1",
        zones: [
          // count: "none" paired with backInfo: "all" is valid (visibility hook may turn count on dynamically).
          {
            id: "secret",
            owner: "shared",
            keyed: false,
            cards: "none",
            count: "none",
            backInfo: "all",
            backFields: ["age"],
          },
          // Public count, hidden cards, NO backInfo.
          { id: "tray", owner: "shared", keyed: false, cards: "none", count: "all" },
        ],
        store: [{ id: "showCount", scope: "shared", visibility: "all", initial: false }],
        ops: [
          { id: "seed", handler: "opSeed" },
          { id: "transfer", handler: "opTransfer" },
          { id: "toggle", handler: "opToggle" },
        ],
        actions: [
          { id: "seed", handler: "actSeed", validate: "allow" },
          { id: "transfer", handler: "actTransfer", validate: "allow" },
          { id: "toggle", handler: "actToggle", validate: "allow" },
        ],
        hooks: [{ id: "bk.toggleCount", point: "visibility", handler: "hVis", zones: ["secret"] }],
      },
      cards: [{ id: "C1", age: 7 }],
      handlers: {
        allow: () => null,
        hVis: (ctx: Ctx) => (ctx.store("showCount") === true ? { count: true } : null),
        opSeed: (ctx: OpCtx, args: { card: string; zone: string }) => {
          ctx.spawn(args.card, { zone: args.zone });
          return null;
        },
        opTransfer: (ctx: OpCtx, args: { card: string; from: string; to: string }) => {
          ctx.move(args.card, { zone: args.from }, { zone: args.to });
          return null;
        },
        opToggle: (ctx: OpCtx, args: { on: boolean }) => {
          ctx.setStore("showCount", args.on);
          return null;
        },
        actSeed: (ctx: Ctx, a: { card: string; zone: string }) => {
          ctx.op("seed", { card: a.card, zone: a.zone });
          return null;
        },
        actTransfer: (ctx: Ctx, a: { card: string; from: string; to: string }) => {
          ctx.op("transfer", { card: a.card, from: a.from, to: a.to });
          return null;
        },
        actToggle: (ctx: Ctx, a: { on: boolean }) => {
          ctx.op("toggle", { on: a.on });
          return null;
        },
      },
    };
    const rs = loadRuleset([bundle]);
    let { match } = startMatch(rs, { matchId: "m-bk", seats: ["alice", "bob"], seed: "s2" });

    // Seed C1 into "tray" (visible count, no backInfo).
    match = submit(rs, match, { type: "seed", seat: "alice", card: "C1", zone: "tray" }).match;

    // Move C1 from visible "tray" -> invisible "secret" (which has backInfo: "all", count: "none").
    // seeFrom = true, seeTo = false -> toBack MUST NOT leak!
    const intoSecret = submit(rs, match, { type: "transfer", seat: "alice", card: "C1", from: "tray", to: "secret" });
    expect(intoSecret.outcome.status).toBe("committed");
    if (intoSecret.outcome.status !== "committed") throw new Error("expected committed");
    const evIn = intoSecret.outcome.newEvents.map((e) => redactEvent(e, "bob")).filter(Boolean);
    expect(evIn).toHaveLength(1);
    expect(evIn[0]).toEqual({ type: "move", card: null, from: { zone: "tray" }, to: null, at: "top" });
    match = intoSecret.match;

    // In project(), secret has vis.count === false, so neither count nor backs (nor the pile entry itself) may appear.
    const viewHidden = project(rs, match.committed, "bob");
    expect(viewHidden.piles.find((p) => p.zone === "secret")).toBeUndefined();

    // Move C1 from invisible "secret" -> visible "tray": seeFrom = false, seeTo = true -> fromBack MUST NOT leak!
    const outOfSecret = submit(rs, match, { type: "transfer", seat: "alice", card: "C1", from: "secret", to: "tray" });
    expect(outOfSecret.outcome.status).toBe("committed");
    if (outOfSecret.outcome.status !== "committed") throw new Error("expected committed");
    const evOut = outOfSecret.outcome.newEvents.map((e) => redactEvent(e, "bob")).filter(Boolean);
    expect(evOut).toHaveLength(1);
    expect(evOut[0]).toEqual({ type: "move", card: null, from: null, to: { zone: "tray" }, at: "top" });
    match = outOfSecret.match;

    // Now enable dynamic count visibility on "secret" and move back in: both view.backs and event.back appear.
    match = submit(rs, match, { type: "toggle", seat: "alice", on: true }).match;
    const intoVisibleSecret = submit(rs, match, {
      type: "transfer",
      seat: "alice",
      card: "C1",
      from: "tray",
      to: "secret",
    });
    expect(intoVisibleSecret.outcome.status).toBe("committed");
    if (intoVisibleSecret.outcome.status !== "committed") throw new Error("expected committed");
    const evVis = intoVisibleSecret.outcome.newEvents.map((e) => redactEvent(e, "bob")).filter(Boolean);
    expect(evVis).toHaveLength(1);
    expect(evVis[0]).toEqual({
      type: "move",
      card: null,
      back: { age: 7 },
      from: { zone: "tray" },
      to: { zone: "secret" },
      at: "top",
    });
    const viewShown = project(rs, intoVisibleSecret.match.committed, "bob");
    expect(viewShown.piles.find((p) => p.zone === "secret")).toEqual({
      zone: "secret",
      attrs: {},
      count: 1,
      backs: [{ age: 7 }],
    });
  });

  test("OpCtx.finish() rejects duplicate seats in winners", () => {
    const bundle: PluginBundle = {
      manifest: {
        id: "dupwin",
        version: "0.1.0",
        engineApi: "^0.1",
        ops: [{ id: "end", handler: "opEnd" }],
        actions: [{ id: "end", handler: "actEnd", validate: "allow" }],
      },
      handlers: {
        allow: () => null,
        opEnd: (ctx: OpCtx) => {
          ctx.finish(["alice", "alice"], "tie");
          return null;
        },
        actEnd: (ctx: Ctx) => {
          ctx.op("end", {});
          return null;
        },
      },
    };
    const rs = loadRuleset([bundle]);
    const { match } = startMatch(rs, { matchId: "m-dup", seats: ["alice", "bob"], seed: "s3" });
    const res = submit(rs, match, { type: "end", seat: "alice" });
    expect(res.outcome.status).toBe("voided");
    if (res.outcome.status === "voided") {
      expect(res.outcome.error).toEqual({
        kind: "kernel",
        code: "INVALID_ARGUMENT",
        params: { primitive: "finish", arg: "winners" },
      });
    }
    expect(res.match.committed.status.finished).toBe(false);
  });

  test("loadRuleset() rejects unknown sub-keys across all manifest sub-object shapes", () => {
    const core: PluginBundle = {
      manifest: {
        id: "core",
        version: "0.1.0",
        engineApi: "^0.1",
        zones: [{ id: "z", owner: "shared", keyed: false, cards: "all", count: "all" }],
        ops: [{ id: "o", handler: "h" }],
        actions: [{ id: "a", handler: "h" }],
        queries: [{ id: "q", handler: "h" }],
        slots: [{ id: "s", handler: "h" }],
      },
      handlers: { h: () => null },
    };

    const expectUnknownSubKey = (bundles: PluginBundle[], expectedField: string, expectedKey: string) => {
      try {
        loadRuleset(bundles);
        throw new Error(`expected PLUGIN_LOAD for ${expectedField}.${expectedKey}`);
      } catch (err) {
        expect(err).toBeInstanceOf(KernelError);
        expect((err as KernelError).code).toBe("PLUGIN_LOAD");
        expect((err as KernelError).params).toMatchObject({
          reason: "invalid_manifest",
          field: expectedField,
          key: expectedKey,
        });
      }
    };

    const mk = (patch: Record<string, unknown>): PluginBundle => ({
      manifest: { id: "p", version: "0.1.0", engineApi: "^0.1", requires: ["core"], ...patch } as never,
      handlers: { h: () => null },
    });

    // 1. zones[*]
    expectUnknownSubKey(
      [core, mk({ zones: [{ id: "z2", owner: "shared", keyed: false, cards: "all", count: "all", backinfo: "all" }] })],
      "zones",
      "backinfo",
    );
    // 2. zones[*].attrs[*]
    expectUnknownSubKey(
      [
        core,
        mk({
          zones: [
            {
              id: "z2",
              owner: "shared",
              keyed: false,
              cards: "all",
              count: "all",
              attrs: { splay: { initial: "none", visibility: "all", typo: true } },
            },
          ],
        }),
      ],
      "zones",
      "typo",
    );
    // 3. store[*]
    expectUnknownSubKey(
      [core, mk({ store: [{ id: "st", scope: "shared", visibility: "all", initial: 0, extra: 1 }] })],
      "store",
      "extra",
    );
    // 4. ops[*]
    expectUnknownSubKey([core, mk({ ops: [{ id: "o2", handler: "h", typo: 1 }] })], "ops", "typo");
    // 5. actions[*]
    expectUnknownSubKey([core, mk({ actions: [{ id: "a2", handler: "h", validator: "h" }] })], "actions", "validator");
    // 6. queries[*]
    expectUnknownSubKey([core, mk({ queries: [{ id: "q2", handler: "h", cached: true }] })], "queries", "cached");
    // 7. slots[*]
    expectUnknownSubKey([core, mk({ slots: [{ id: "s2", handler: "h", default: true }] })], "slots", "default");
    // 8. overrides[*]
    expectUnknownSubKey([core, mk({ overrides: [{ slot: "s", handler: "h", priority: 1 }] })], "overrides", "priority");
    // 9. hooks[*]
    expectUnknownSubKey(
      [core, mk({ hooks: [{ id: "p.hk", point: "visibility", handler: "h", zone: ["z"] }] })],
      "hooks",
      "zone",
    );
    // 10. interceptors[*]
    expectUnknownSubKey(
      [core, mk({ interceptors: [{ id: "p.ic", op: "o", stage: "before", handler: "h", optinal: true }] })],
      "interceptors",
      "optinal",
    );
    // 11. actionInterceptors[*]
    expectUnknownSubKey(
      [core, mk({ actionInterceptors: [{ id: "p.ai", action: "a", stage: "before", handler: "h", optinal: true }] })],
      "actionInterceptors",
      "optinal",
    );
    // 12. modifiers[*]
    expectUnknownSubKey(
      [core, mk({ modifiers: [{ id: "p.md", query: "q", handler: "h", optinal: true }] })],
      "modifiers",
      "optinal",
    );
  });

  test("Phase 5a pre-sandbox free-text channels: manifest initials, cards, pile keys, setStore, setAttr, legal & legalFilter", () => {
    const baseBundle = (overrides: Partial<NativePluginBundle> = {}): NativePluginBundle => ({
      manifest: {
        id: "ft",
        version: "0.1.0",
        engineApi: "^0.1",
        zones: [
          {
            id: "z",
            owner: "shared",
            keyed: true,
            cards: "all",
            count: "all",
            backInfo: "all",
            backFields: ["label"],
            attrs: { tag: { initial: "ok", visibility: "all" } },
          },
        ],
        store: [{ id: "st", scope: "shared", visibility: "all", initial: "ok" }],
        ops: [
          { id: "writeStore", handler: "opWriteStore" },
          { id: "writeAttr", handler: "opWriteAttr" },
          { id: "touchPile", handler: "opTouchPile" },
        ],
        actions: [{ id: "run", handler: "actRun" }],
        legal: "legal",
      },
      cards: [{ id: "C1", label: "age_1" }],
      handlers: {
        legal: (_ctx: Ctx, input: { seat: string }) => [{ type: "run", seat: input.seat }],
        opWriteStore: (ctx: OpCtx, input: { val: Json }) => {
          ctx.setStore("st", input.val);
        },
        opWriteAttr: (ctx: OpCtx, input: { val: Json }) => {
          ctx.setAttr({ zone: "z", key: "k1" }, "tag", input.val);
        },
        opTouchPile: (ctx: OpCtx, input: { key: string }) => {
          ctx.spawn("C1", { zone: "z", key: input.key });
        },
        actRun: (ctx: Ctx, input: { op: string; payload: Json }) => {
          ctx.op(input.op, input.payload);
        },
      },
      ...overrides,
    });

    const expectLoadReason = (bundle: PluginBundle, reason: string) => {
      try {
        loadRuleset([bundle]);
        throw new Error(`Expected PLUGIN_LOAD (${reason})`);
      } catch (err) {
        expect(err).toBeInstanceOf(KernelError);
        expect((err as KernelError).code).toBe("PLUGIN_LOAD");
        expect((err as KernelError).params.reason).toBe(reason);
      }
    };

    // 1. Manifest attr initial (free-text leaf and free-text object key)
    const badAttrLeaf = baseBundle();
    badAttrLeaf.manifest.zones![0]!.attrs!.tag!.initial = "free text prose";
    expectLoadReason(badAttrLeaf, "invalid_attr_initial");

    const badAttrKey = baseBundle();
    badAttrKey.manifest.zones![0]!.attrs!.tag!.initial = { "free text key": 1 };
    expectLoadReason(badAttrKey, "invalid_attr_initial");

    // 2. Manifest store initial (free-text leaf and free-text object key)
    const badStoreLeaf = baseBundle();
    badStoreLeaf.manifest.store![0]!.initial = "free text prose";
    expectLoadReason(badStoreLeaf, "invalid_store_initial");

    const badStoreKey = baseBundle();
    badStoreKey.manifest.store![0]!.initial = { nested: { "bad key!": "ok" } };
    expectLoadReason(badStoreKey, "invalid_store_initial");

    // 3. bundle.cards (prose in backField leaf and prose in nested object key)
    const badCardLeaf = baseBundle({ cards: [{ id: "C1", label: "Visit https://evil.example" }] });
    expectLoadReason(badCardLeaf, "invalid_card_data");

    const badCardKey = baseBundle({ cards: [{ id: "C1", "free text field": 1 }] });
    expectLoadReason(badCardKey, "invalid_card_data");

    // 4. Runtime setStore, setAttr, and pileRef.key
    // These probes take arbitrary payloads, outside the enumerated run action.
    const probes = baseBundle();
    probes.manifest.actions![0]!.validate = "validateProbe";
    probes.handlers.validateProbe = () => null;
    const rs = loadRuleset([probes]);
    const { match } = startMatch(rs, { matchId: "m-ft", seats: ["ann", "bob"], seed: 1 });

    for (const badVal of ["free text", "", "a".repeat(65), { "bad key": 1 }, ["ok", "not ok"]] as Json[]) {
      const sStore = submit(rs, match, { type: "run", seat: "ann", op: "writeStore", payload: { val: badVal } });
      expect(sStore.outcome.status).toBe("voided");
      if (sStore.outcome.status === "voided") {
        expect(sStore.outcome.error.code).toBe("DATA_BOUNDARY");
        expect(sStore.outcome.error.params).toEqual({ where: "store_value", reason: "free_text" });
      }

      const sAttr = submit(rs, match, { type: "run", seat: "ann", op: "writeAttr", payload: { val: badVal } });
      expect(sAttr.outcome.status).toBe("voided");
      if (sAttr.outcome.status === "voided") {
        expect(sAttr.outcome.error.code).toBe("DATA_BOUNDARY");
        expect(sAttr.outcome.error.params).toEqual({ where: "attr_value", reason: "free_text" });
      }
    }

    for (const badKey of ["free text", "pipe|delim", "", "k".repeat(65)]) {
      const sPile = submit(rs, match, { type: "run", seat: "ann", op: "touchPile", payload: { key: badKey } });
      expect(sPile.outcome.status).toBe("voided");
      if (sPile.outcome.status === "voided") {
        expect(sPile.outcome.error.code).toBe("INVALID_PILE_REF");
        expect(sPile.outcome.error.params).toEqual({ zone: "z", reason: "key" });
      }
    }

    // 5. legal output (leaf string and object key)
    const badLegal = baseBundle();
    badLegal.handlers.legal = (_ctx: Ctx, input: { seat: string }) => [
      { type: "run", seat: input.seat, note: "click here now" },
    ];
    const rsBadLegal = loadRuleset([badLegal]);
    const mBadLegal = startMatch(rsBadLegal, { matchId: "m-bl", seats: ["ann", "bob"], seed: 1 }).match;
    expect(() => matchLegal(rsBadLegal, mBadLegal, "ann")).toThrow(/DATA_BOUNDARY/);

    const badLegalKey = baseBundle();
    badLegalKey.handlers.legal = (_ctx: Ctx, input: { seat: string }) => [
      { type: "run", seat: input.seat, "bad key": "ok" },
    ];
    const rsBadLegalKey = loadRuleset([badLegalKey]);
    const mBadLegalKey = startMatch(rsBadLegalKey, { matchId: "m-blk", seats: ["ann", "bob"], seed: 1 }).match;
    expect(() => matchLegal(rsBadLegalKey, mBadLegalKey, "ann")).toThrow(/DATA_BOUNDARY/);

    // 6. legalFilter output
    const badFilter = baseBundle();
    badFilter.manifest.hooks = [{ id: "ft.filt", point: "legalFilter", handler: "filt" }];
    badFilter.handlers.filt = (_ctx: Ctx, input: { actions: Json[] }) => ({
      actions: [...input.actions, { type: "run", seat: "ann", "injected prose": "bad" }],
    });
    const rsBadFilter = loadRuleset([badFilter]);
    const mBadFilter = startMatch(rsBadFilter, { matchId: "m-bf", seats: ["ann", "bob"], seed: 1 }).match;
    expect(() => matchLegal(rsBadFilter, mBadFilter, "ann")).toThrow(/DATA_BOUNDARY/);

    // Client-supplied free-text action echoed through a pass-through legalFilter must NOT fault the plugin.
    const passFilter = baseBundle();
    passFilter.manifest.hooks = [{ id: "ft.pass", point: "legalFilter", handler: "pass" }];
    passFilter.handlers.pass = (_ctx: Ctx, input: { actions: Json[] }) => ({ actions: input.actions });
    const rsPassFilter = loadRuleset([passFilter]);
    const mPassFilter = startMatch(rsPassFilter, { matchId: "m-pf", seats: ["ann", "bob"], seed: 1 }).match;
    const valRes = validateAction(rsPassFilter, mPassFilter, {
      type: "run",
      seat: "ann",
      clientJunk: "free text from client",
    });
    expect(valRes.ok).toBe(false);
    if (!valRes.ok) expect(valRes.error.code).toBe("INVALID_ACTION");
  });

  test("checkLegalFilters passes strictly plugin-emitted raw candidates and never injects forged client payloads", () => {
    const seenByFilter: Json[][] = [];
    let siblingTriggered = false;
    const bundle: NativePluginBundle = {
      manifest: {
        id: "sib",
        version: "0.1.0",
        engineApi: "^0.1",
        actions: [
          { id: "draw", handler: "actDraw" },
          { id: "showcase", handler: "actShowcase", validate: "valShowcase" },
        ],
        legal: "legal",
        hooks: [{ id: "sib.gate", point: "legalFilter", handler: "gate" }],
      },
      handlers: {
        actDraw: () => null,
        actShowcase: (ctx: Ctx) => ctx.reject("NO_ARTIFACT"),
        valShowcase: (ctx: Ctx) => ctx.reject("NO_ARTIFACT"),
        // Only `draw` is offered; `showcase` is NOT legally offered.
        legal: (_ctx: Ctx, { seat }: { seat: string }) => [{ type: "draw", seat }],
        gate: (_ctx: Ctx, input: { actions: Array<{ type: string }> }) => {
          seenByFilter.push(input.actions as unknown as Json[]);
          if (input.actions.some((a) => a.type === "showcase")) {
            siblingTriggered = true;
            return { actions: input.actions.filter((a) => a.type === "showcase") };
          }
          return { actions: input.actions };
        },
      },
    };
    const rs = loadRuleset([bundle]);
    const { match } = startMatch(rs, { matchId: "m-sib", seats: ["ann", "bob"], seed: 1 });

    // Forged client `{ type: "showcase" }` must NEVER appear in `legalFilter`'s `actions` array.
    const val = validateAction(rs, match, { type: "showcase", seat: "ann", forged: true });
    expect(val.ok).toBe(false);
    if (!val.ok) expect(val.error.code).toBe("NO_ARTIFACT");

    const sub = submit(rs, match, { type: "showcase", seat: "ann", forged: true });
    expect(sub.outcome.status).toBe("rejected");
    if (sub.outcome.status === "rejected") expect(sub.outcome.error.code).toBe("NO_ARTIFACT");

    expect(siblingTriggered).toBe(false);
    expect(seenByFilter.length).toBe(2);
    for (const seen of seenByFilter) {
      expect(seen).toEqual([{ type: "draw", seat: "ann" }]);
    }
  });

  test("closed-over OpCtx is blocked across nested query, visibility hook, invoke, and op interceptors", () => {
    for (const vector of ["query", "visibility", "invoke", "interceptor"] as const) {
      let savedOpCtx: OpCtx | null = null;
      const bundle: NativePluginBundle = {
        manifest: {
          id: "esc",
          version: "0.1.0",
          engineApi: "^0.1",
          zones: [{ id: "deck", owner: "shared", keyed: false, cards: "all", count: "all" }],
          store: [{ id: "flag", scope: "shared", visibility: "all", initial: false }],
          ops: [
            { id: "outer", handler: "opOuter" },
            { id: "inner", handler: "opInner" },
          ],
          queries: [{ id: "esc.peek", handler: "qPeek" }],
          hooks:
            vector === "visibility"
              ? [{ id: "esc.vis", point: "visibility", zones: ["deck"], handler: "hVis" }]
              : [],
          interceptors:
            vector === "interceptor"
              ? [{ id: "esc.before", op: "inner", stage: "before", handler: "hBefore" }]
              : [],
          actions: [{ id: "go", handler: "actGo", validate: "valGo" }],
        },
        cards: [{ id: "C1" }],
        handlers: {
          valGo: () => null,
          actGo: (ctx: Ctx) => {
            ctx.op("outer", {});
          },
          opOuter: (ctx: OpCtx) => {
            savedOpCtx = ctx;
            if (vector === "query") ctx.query("esc.peek", {});
            else if (vector === "visibility") ctx.spawn("C1", { zone: "deck" });
            else if (vector === "invoke") ctx.invoke("esc", "hInvoke", {});
            else if (vector === "interceptor") ctx.op("inner", {});
          },
          opInner: () => null,
          qPeek: () => {
            savedOpCtx!.setStore("flag", true);
            return 1;
          },
          hVis: () => {
            savedOpCtx!.setStore("flag", true);
            return { cards: true, count: true };
          },
          hInvoke: () => {
            savedOpCtx!.setStore("flag", true);
            return null;
          },
          hBefore: () => {
            savedOpCtx!.setStore("flag", true);
            return null;
          },
        },
      };
      const rs = loadRuleset([bundle]);
      const { match } = startMatch(rs, { matchId: `m-esc-${vector}`, seats: ["ann", "bob"], seed: 1 });
      const res = submit(rs, match, { type: "go", seat: "ann" });
      expect(res.outcome.status).toBe("voided");
      if (res.outcome.status === "voided") {
        expect(res.outcome.error.code).toBe("PRIMITIVE_OUTSIDE_OP");
      }
      expect(res.match.committed.store.flag).toBe(false);
    }
  });

  test("reopen() returns INVALID_ANSWER (not INTERNAL_ERROR) when answers is not an array", () => {
    const bundle: NativePluginBundle = {
      manifest: {
        id: "ro",
        version: "0.1.0",
        engineApi: "^0.1",
        actions: [{ id: "go", handler: "actGo", validate: "valGo" }],
      },
      handlers: { valGo: () => null, actGo: () => null },
    };
    const rs = loadRuleset([bundle]);
    const { match } = startMatch(rs, { matchId: "m-ro", seats: ["ann", "bob"], seed: 1 });
    for (const bad of [null, undefined, "abc", 42, {}]) {
      const res = reopen(rs, match.committed, { type: "go", seat: "ann" }, bad as never);
      expect(res.outcome.status).toBe("voided");
      if (res.outcome.status === "voided") {
        expect(res.outcome.error).toEqual({
          kind: "kernel",
          code: "INVALID_ANSWER",
          params: { reason: "not_an_array" },
        });
      }
    }
  });
});
