import { describe, expect, test } from "bun:test";
import {
  answer,
  cloneData,
  createMatch,
  hashData,
  KernelError,
  legalActions,
  loadRuleset,
  matchLegal,
  matchView,
  redactEvent,
  resolve,
  RuleViolation,
  startMatch,
  submit,
  toErrorInfo,
  type Ctx,
  type KernelState,
  type Notice,
  type OpCtx,
  type PluginBundle,
} from "../src/index.ts";
import { toyPlugin } from "./toy-plugin.ts";

const seats = ["ann", "ben"];

function fresh(bundle: PluginBundle = toyPlugin()) {
  const ruleset = loadRuleset([bundle]);
  const { match } = startMatch(ruleset, { matchId: "m1", seats, seed: "kernel-seed" });
  return { ruleset, match };
}

function handOf(state: KernelState, seat: string): string[] {
  return state.piles[`hand|${seat}|`]?.cards ?? [];
}

/** Paths of every object or array reachable from `value` that is not frozen. */
function mutablePaths(value: unknown, path = "$"): string[] {
  if (value === null || typeof value !== "object") return [];
  const out = Object.isFrozen(value) ? [] : [path];
  for (const [key, child] of Object.entries(value)) out.push(...mutablePaths(child, `${path}.${key}`));
  return out;
}

/** Paths of every value reachable from `value` that is not JSON data. */
function nonJsonPaths(value: unknown, path = "$"): string[] {
  if (value === null || typeof value === "boolean" || typeof value === "string") return [];
  if (typeof value === "number") return Number.isFinite(value) ? [] : [path];
  if (typeof value !== "object") return [path];
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) return [path];
  return Object.entries(value).flatMap(([key, child]) => nonJsonPaths(child, `${path}.${key}`));
}

describe("ruleset loading", () => {
  test("rejects a manifest that references a missing handler", () => {
    const bundle = toyPlugin();
    const { opPlay: _drop, ...handlers } = bundle.handlers;
    expect(() => loadRuleset([{ ...bundle, handlers }])).toThrow(/missing_handler/);
  });

  test("rejects an incompatible engine API range", () => {
    const bundle = toyPlugin();
    expect(() =>
      loadRuleset([{ ...bundle, manifest: { ...bundle.manifest, engineApi: "^1.0" } }]),
    ).toThrow(/engine_api_mismatch/);
  });

  test("rejects duplicate card ids across plugins", () => {
    const a = toyPlugin();
    const b: PluginBundle = {
      manifest: { id: "other", version: "0.1.0", engineApi: "^0.1" },
      handlers: {},
      cards: [{ id: "c1" }],
    };
    expect(() => loadRuleset([a, b])).toThrow(/duplicate_card/);
  });
});

describe("resolve: one action plus its decisions is one transaction", () => {
  test("suspends on a decision without touching committed state, then commits on the last answer", () => {
    const { ruleset, match } = fresh();
    const before = structuredClone(match.committed);

    const first = resolve(ruleset, match.committed, { type: "deal", seat: "ann" });
    expect(first.kind).toBe("needs");
    if (first.kind !== "needs") return;
    expect(first.choice.seat).toBe("ann");
    expect(first.choice.prompt).toBe("toy.play");
    expect(handOf(first.previewState, "ann")).toHaveLength(2);
    expect(match.committed).toEqual(before);

    const pick = first.choice.options[0]!.id;
    const second = resolve(ruleset, match.committed, { type: "deal", seat: "ann" }, [[pick]], {
      expect: { events: first.previewEvents, choices: first.choices },
    });
    expect(second.kind).toBe("needs");
    if (second.kind !== "needs") return;
    expect(second.choice.seat).toBe("ben");
    expect(second.previewEvents.slice(0, first.previewEvents.length)).toEqual(first.previewEvents);

    const done = resolve(ruleset, match.committed, { type: "deal", seat: "ann" }, [[pick], ["up"]], {
      expect: { events: second.previewEvents, choices: second.choices },
    });
    expect(done.kind).toBe("done");
    if (done.kind !== "done") return;
    expect(done.newState.version).toBe(before.version + 1);
    expect(done.newState.piles["table|ann|main"]).toEqual({
      ref: { zone: "table", seat: "ann", key: "main" },
      cards: [pick],
      attrs: { flag: "up" },
    });
    expect(match.committed).toEqual(before);
  });

  test("the same seed and the same commands give the same state hash", () => {
    const run = () => {
      const { ruleset, match } = fresh();
      let m = submit(ruleset, match, { type: "deal", seat: "ann" }).match;
      m = answer(ruleset, m, "ann", [m.open!.pending.options[1]!.id]).match;
      m = answer(ruleset, m, "ben", []).match;
      return hashData(m.committed);
    };
    expect(run()).toBe(run());
  });
});

describe("match record: no interleaving, no undo, only the chooser answers", () => {
  test("refuses a new action while a resolution is open", () => {
    const { ruleset, match } = fresh();
    const opened = submit(ruleset, match, { type: "deal", seat: "ann" }).match;
    const step = submit(ruleset, opened, { type: "noop", seat: "ben" });
    expect(step.outcome.status).toBe("rejected");
    if (step.outcome.status === "rejected") expect(step.outcome.error.code).toBe("RESOLUTION_OPEN");
    expect(step.match).toBe(opened);
  });

  test("refuses an answer from a seat that is not the pending chooser", () => {
    const { ruleset, match } = fresh();
    const opened = submit(ruleset, match, { type: "deal", seat: "ann" }).match;
    const step = answer(ruleset, opened, "ben", [opened.open!.pending.options[0]!.id]);
    expect(step.outcome.status).toBe("rejected");
    if (step.outcome.status === "rejected") expect(step.outcome.error.code).toBe("NOT_PENDING_CHOOSER");
    expect(step.match).toBe(opened);
  });

  test("an invalid answer is refused and the chain stays open", () => {
    const { ruleset, match } = fresh();
    let m = submit(ruleset, match, { type: "deal", seat: "ann" }).match;
    m = answer(ruleset, m, "ann", [m.open!.pending.options[0]!.id]).match;
    const step = answer(ruleset, m, "ben", ["down"]);
    expect(step.outcome.status).toBe("rejected");
    if (step.outcome.status === "rejected") expect(step.outcome.error.params.reason).toBe("disabled_option");
    expect(step.match.open).not.toBeNull();
  });

  test("legal actions while open: only the chooser's answer", () => {
    const { ruleset, match } = fresh();
    const opened = submit(ruleset, match, { type: "deal", seat: "ann" }).match;
    expect(matchLegal(ruleset, opened, "ben")).toEqual([]);
    const legal = matchLegal(ruleset, opened, "ann");
    expect(legal).toHaveLength(1);
    expect((legal[0] as { type: string }).type).toBe("answer");
  });
});

describe("faults void the chain", () => {
  test("a fault after answers leaves committed state exactly as before the action", () => {
    let calls = 0;
    const bundle = toyPlugin({
      onPlay: () => {
        calls++;
        // Fails on the run that has the play answer, i.e. after one decision.
        throw new Error("injected");
      },
    });
    const { ruleset, match } = fresh(bundle);
    const before = structuredClone(match.committed);
    const opened = submit(ruleset, match, { type: "deal", seat: "ann" });
    expect(opened.outcome.status).toBe("pending");
    const step = answer(ruleset, opened.match, "ann", [opened.match.open!.pending.options[0]!.id]);
    expect(step.outcome.status).toBe("voided");
    if (step.outcome.status === "voided") {
      expect(step.outcome.error.code).toBe("HANDLER_ERROR");
      expect(step.outcome.notices[0]!.type).toBe("resolution_voided");
    }
    expect(step.match.open).toBeNull();
    expect(step.match.committed).toEqual(before);
    expect(hashData(step.match.committed)).toBe(hashData(before));
    expect(calls).toBe(1);
  });

  test("an op budget overrun is a fault, never a partial commit", () => {
    const { ruleset, match } = fresh();
    const before = structuredClone(match.committed);
    const step = submit(ruleset, match, { type: "deal", seat: "ann" }, { budgets: { ops: 1 } });
    expect(step.outcome.status).toBe("voided");
    if (step.outcome.status === "voided") {
      expect(step.outcome.error.code).toBe("BUDGET_EXCEEDED");
      expect(step.outcome.notices).toEqual([{ type: "resolution_voided", error: step.outcome.error }]);
    }
    expect(step.match.committed).toEqual(before);
  });

  test("a voided chain leaves committed eventSeq and version untouched; the next commit advances both", () => {
    let fail = true;
    const { ruleset, match } = fresh(
      toyPlugin({
        onPlay: () => {
          if (fail) throw new Error("mid-chain fault");
        },
      }),
    );
    const baseVersion = match.committed.version;
    const baseEventSeq = match.committed.eventSeq;

    const opened = submit(ruleset, match, { type: "deal", seat: "ann" });
    expect(opened.outcome.status).toBe("pending");
    if (opened.outcome.status !== "pending") throw new Error("expected pending");
    expect(opened.outcome.events.length).toBeGreaterThan(0);
    expect(opened.match.committed.version).toBe(baseVersion);
    expect(opened.match.committed.eventSeq).toBe(baseEventSeq);

    const voided = answer(ruleset, opened.match, "ann", [opened.outcome.pending.options[0]!.id]);
    expect(voided.outcome.status).toBe("voided");
    expect(voided.match.open).toBeNull();
    expect(voided.match.committed.version).toBe(baseVersion);
    expect(voided.match.committed.eventSeq).toBe(baseEventSeq);

    fail = false;
    let step = submit(ruleset, voided.match, { type: "deal", seat: "ann" });
    if (step.outcome.status !== "pending") throw new Error("expected pending");
    expect(step.outcome.events[0]!.seq).toBe(baseEventSeq);
    step = answer(ruleset, step.match, "ann", [step.outcome.pending.options[0]!.id]);
    step = answer(ruleset, step.match, "ben", ["up"]);
    expect(step.outcome.status).toBe("committed");
    if (step.outcome.status !== "committed") throw new Error("expected committed");
    expect(step.match.committed.version).toBe(baseVersion + 1);
    expect(step.match.committed.eventSeq).toBe(baseEventSeq + step.outcome.events.length);
  });
});

describe("determinism guard", () => {
  test("a plugin with hidden module state trips NONDETERMINISM on re-run", () => {
    let hidden = 0;
    const bundle = toyPlugin();
    const sneaky: PluginBundle = {
      ...bundle,
      handlers: {
        ...bundle.handlers,
        actDeal(ctx: Ctx, action: { seat: string }) {
          hidden++;
          ctx.op("note", { seat: action.seat, value: `v${hidden}` });
          ctx.choose({ seat: action.seat, prompt: "toy.any", options: [{ id: "ok" }], min: 1, max: 1 });
        },
      },
    };
    const { ruleset, match } = fresh(sneaky);
    const before = structuredClone(match.committed);
    const opened = submit(ruleset, match, { type: "deal", seat: "ann" });
    expect(opened.outcome.status).toBe("pending");
    const step = answer(ruleset, opened.match, "ann", ["ok"]);
    expect(step.outcome.status).toBe("voided");
    if (step.outcome.status === "voided") {
      expect(step.outcome.error.code).toBe("NONDETERMINISM");
      expect(step.outcome.error.params.plugin).toBe("toy");
    }
    expect(step.match.committed).toEqual(before);
  });

  test("NONDETERMINISM names the plugin whose code diverged, even when it calls another plugin's op", () => {
    let hidden = 0;
    const fan: PluginBundle = {
      manifest: {
        id: "fan",
        version: "0.1.0",
        engineApi: "^0.1",
        requires: ["toy"],
        actions: [{ id: "fanAct", handler: "act", validate: "allow" }],
      },
      handlers: {
        allow: () => null,
        act(ctx: Ctx, action: { seat: string }) {
          hidden++;
          ctx.op("note", { seat: action.seat, value: `v${hidden}` });
          ctx.choose({ seat: action.seat, prompt: "fan.any", options: [{ id: "ok" }], min: 1, max: 1 });
        },
      },
    };
    const ruleset = loadRuleset([toyPlugin(), fan]);
    const { match } = startMatch(ruleset, { matchId: "m", seats, seed: 3 });
    const opened = submit(ruleset, match, { type: "fanAct", seat: "ann" });
    const step = answer(ruleset, opened.match, "ann", ["ok"]);
    expect(step.outcome.status).toBe("voided");
    if (step.outcome.status === "voided") {
      expect(step.outcome.error.code).toBe("NONDETERMINISM");
      expect(step.outcome.error.params.plugin).toBe("fan");
    }
  });

  test("a decision inside a nested op suspends and resumes like any other (choice anywhere)", () => {
    const bundle = toyPlugin();
    const nested: PluginBundle = {
      ...bundle,
      manifest: {
        ...bundle.manifest,
        ops: [...bundle.manifest.ops!, { id: "outer", handler: "opOuter" }, { id: "inner", handler: "opInner" }],
      },
      handlers: {
        ...bundle.handlers,
        opOuter(ctx: OpCtx, args: { seat: string }) {
          return ctx.op<string>("inner", args);
        },
        opInner(ctx: OpCtx, args: { seat: string }) {
          const [value] = ctx.choose({
            seat: args.seat,
            prompt: "toy.inner",
            options: [{ id: "x" }, { id: "y" }],
            min: 1,
            max: 1,
          });
          ctx.setStore("secret", value, args.seat);
          return value!;
        },
        actNoop(ctx: Ctx, action: { seat: string }) {
          const value = ctx.op<string>("outer", { seat: action.seat });
          ctx.op("note", { seat: action.seat, value: `${value}2` });
        },
      },
    };
    const { ruleset, match } = fresh(nested);
    const opened = submit(ruleset, match, { type: "noop", seat: "ben" });
    expect(opened.outcome.status).toBe("pending");
    const done = answer(ruleset, opened.match, "ben", ["y"]);
    expect(done.outcome.status).toBe("committed");
    expect((done.match.committed.store.secret as Record<string, string>).ben).toBe("y2");
  });

  test("swallowing the suspension signal is a handler error", () => {
    const bundle = toyPlugin();
    const swallowing: PluginBundle = {
      ...bundle,
      handlers: {
        ...bundle.handlers,
        actDeal(ctx: Ctx, action: { seat: string }) {
          try {
            ctx.choose({ seat: action.seat, prompt: "toy.any", options: [{ id: "ok" }], min: 1, max: 1 });
          } catch {
            // wrong: the kernel's unwinding signal must not be caught
          }
        },
      },
    };
    const { ruleset, match } = fresh(swallowing);
    const step = submit(ruleset, match, { type: "deal", seat: "ann" });
    expect(step.outcome.status).toBe("voided");
    if (step.outcome.status === "voided") {
      expect(step.outcome.error.params.reason).toBe("control_signal_swallowed");
    }
  });
});

describe("sandbox-ready boundary (§A6)", () => {
  const voidedOf = <E extends Record<string, unknown>>(error: E) => ({
    status: "voided",
    error,
    notices: [{ type: "resolution_voided", error }],
  });

  test("op arguments must be plain data", () => {
    const bundle = toyPlugin();
    const leaky: PluginBundle = {
      ...bundle,
      handlers: {
        ...bundle.handlers,
        actNoop(ctx: Ctx, action: { seat: string }) {
          ctx.op("note", { seat: action.seat, value: () => 1 });
        },
      },
    };
    const { ruleset, match } = fresh(leaky);
    const step = submit(ruleset, match, { type: "noop", seat: "ann" });
    expect(step.outcome.status).toBe("voided");
    if (step.outcome.status === "voided") expect(step.outcome.error.code).toBe("DATA_BOUNDARY");
  });

  test("a plugin exception's text never reaches the outcome; the host gets it through onPluginError", () => {
    const bundle = toyPlugin({
      onPlay: () => {
        throw new Error("ben holds c3 and c7");
      },
    });
    const { ruleset, match } = fresh(bundle);
    const opened = submit(ruleset, match, { type: "deal", seat: "ann" });
    const reports: Array<{ plugin: string; handler: string; error: unknown }> = [];
    const step = answer(ruleset, opened.match, "ann", [opened.match.open!.pending.options[0]!.id], {
      onPluginError: (report) => reports.push(report),
    });
    if (step.outcome.status !== "voided") throw new Error("expected voided");
    expect(step.outcome.error).toEqual({
      kind: "kernel",
      code: "HANDLER_ERROR",
      params: { plugin: "toy", handler: "opPlay", reason: "threw" },
    });
    expect(JSON.stringify(step.outcome)).not.toContain("holds");
    expect(reports).toHaveLength(1);
    expect(reports[0]!.plugin).toBe("toy");
    expect(reports[0]!.handler).toBe("opPlay");
    expect((reports[0]!.error as Error).message).toBe("ben holds c3 and c7");
  });

  test("a host diagnostics hook that throws does not change the outcome", () => {
    const bundle = toyPlugin({
      onPlay: () => {
        throw new Error("boom");
      },
    });
    const { ruleset, match } = fresh(bundle);
    const opened = submit(ruleset, match, { type: "deal", seat: "ann" });
    const step = answer(ruleset, opened.match, "ann", [opened.match.open!.pending.options[0]!.id], {
      onPluginError: () => {
        throw new Error("hook failed");
      },
    });
    expect(step.outcome.status).toBe("voided");
    if (step.outcome.status === "voided") expect(step.outcome.error.code).toBe("HANDLER_ERROR");
  });

  test("rule violations carry a key and typed params, not free text", () => {
    const rejecting = (code: string, params: Record<string, unknown>): PluginBundle => {
      const bundle = toyPlugin();
      return {
        ...bundle,
        handlers: {
          ...bundle.handlers,
          actNoop(ctx: Ctx) {
            ctx.reject(code, params as never);
          },
        },
      };
    };
    const outcomeOf = (bundle: PluginBundle) => {
      const { ruleset, match } = fresh(bundle);
      return submit(ruleset, match, { type: "noop", seat: "ann" }).outcome;
    };

    const ok = outcomeOf(rejecting("NOT_YOUR_TURN", { active: "ben", n: 2, flag: true, none: null }));
    expect(ok).toEqual({
      status: "rejected",
      error: { kind: "rule", code: "NOT_YOUR_TURN", plugin: "toy", params: { active: "ben", n: 2, flag: true, none: null } },
    });

    for (const [code, params, reason] of [
      ["ben holds c3", {}, "code"],
      ["NOT_YOUR_TURN", { hint: "ben holds c3" }, "param_value"],
      ["NOT_YOUR_TURN", { nested: { card: "c3" } }, "param_value"],
    ] as const) {
      const outcome = outcomeOf(rejecting(code, params));
      if (outcome.status !== "voided") throw new Error("expected voided");
      expect(outcome.error).toEqual({ kind: "kernel", code: "INVALID_REJECT", params: { plugin: "toy", reason } });
      expect(JSON.stringify(outcome)).not.toContain("holds");
    }
  });

  test("rule violations refuse free-text param keys and non-object params", () => {
    for (const [params, reason] of [
      [{ "ben holds c3 and c7": true }, "param_key"],
      [["c3"], "params"],
      [null, "params"],
      ["c3", "params"],
    ] as const) {
      const bundle = toyPlugin();
      const { ruleset, match } = fresh({
        ...bundle,
        handlers: {
          ...bundle.handlers,
          actNoop(ctx: Ctx) {
            ctx.reject("NOT_YOUR_TURN", params as never);
          },
        },
      });
      const outcome = submit(ruleset, match, { type: "noop", seat: "ann" }).outcome;
      if (outcome.status !== "voided") throw new Error("expected voided");
      expect(outcome.error).toEqual({ kind: "kernel", code: "INVALID_REJECT", params: { plugin: "toy", reason } });
    }
  });

  test("choice params refuse free-text keys", () => {
    const bundle = toyPlugin();
    const { ruleset, match } = fresh({
      ...bundle,
      handlers: {
        ...bundle.handlers,
        actNoop(ctx: Ctx, action: { seat: string }) {
          ctx.choose({
            seat: action.seat,
            prompt: "toy.any",
            params: { "ben holds c3": 1 },
            options: [{ id: "ok" }],
            min: 1,
            max: 1,
          });
        },
      },
    });
    const outcome = submit(ruleset, match, { type: "noop", seat: "ann" }).outcome;
    if (outcome.status !== "voided") throw new Error("expected voided");
    expect(outcome.error.code).toBe("INVALID_CHOICE_SPEC");
    expect(outcome.error.params.reason).toBe("param_key");
  });

  test("kernel errors never echo plugin-supplied text, in rejected or voided outcomes", () => {
    const TEXT = "ben holds c3 and c7";
    const probes: Array<[string, (ctx: OpCtx) => void]> = [
      ["op", (ctx) => ctx.op(TEXT)],
      ["store", (ctx) => ctx.store(TEXT)],
      ["store seat", (ctx) => ctx.store("secret", TEXT)],
      ["card", (ctx) => ctx.card(TEXT)],
      ["pile zone", (ctx) => ctx.pile({ zone: TEXT })],
      ["invoke", (ctx) => ctx.invoke("toy", TEXT)],
      ["invoke plugin", (ctx) => ctx.invoke(TEXT, "legal")],
      ["spawn", (ctx) => ctx.spawn(TEXT, { zone: "pool" })],
      ["move", (ctx) => ctx.move(TEXT, { zone: "pool" }, { zone: "hand", seat: "ann" })],
      ["setAttr", (ctx) => ctx.setAttr({ zone: "table", seat: "ann", key: "main" }, TEXT, 1)],
      ["setStore", (ctx) => ctx.setStore(TEXT, 1)],
      ["setStore seat", (ctx) => ctx.setStore("secret", 1, TEXT)],
    ];
    for (const [name, probe] of probes) {
      const bundle = toyPlugin();
      const probing: PluginBundle = {
        ...bundle,
        manifest: { ...bundle.manifest, ops: [...bundle.manifest.ops!, { id: "probe", handler: "opProbe" }] },
        handlers: {
          ...bundle.handlers,
          opProbe(ctx: OpCtx) {
            probe(ctx);
          },
          // Voided path: the probe fails after one answered decision.
          actDeal(ctx: Ctx, action: { seat: string }) {
            ctx.choose({ seat: action.seat, prompt: "toy.any", options: [{ id: "ok" }], min: 1, max: 1 });
            ctx.op("probe");
          },
          // Rejected path: the probe fails before any decision.
          actNoop(ctx: Ctx) {
            ctx.op("probe");
          },
        },
      };
      const { ruleset, match } = fresh(probing);
      const immediate = submit(ruleset, match, { type: "noop", seat: "ann" }).outcome;
      const opened = submit(ruleset, match, { type: "deal", seat: "ann" });
      const midChain = answer(ruleset, opened.match, "ann", ["ok"]).outcome;
      expect({ name, status: immediate.status }).toEqual({ name, status: "voided" });
      expect({ name, status: midChain.status }).toEqual({ name, status: "voided" });
      for (const outcome of [immediate, midChain]) {
        expect({ name, text: JSON.stringify(outcome).includes("holds") }).toEqual({ name, text: false });
        expect({ name, redacted: (outcome as { error: { redacted?: boolean } }).error.redacted }).toEqual({
          name,
          redacted: true,
        });
        expect({ name, mutable: mutablePaths(outcome) }).toEqual({ name, mutable: [] });
      }
    }
  });

  test("an exception thrown while reading a handler's return value is a handler error without its text", () => {
    const bundle = toyPlugin();
    const reports: Array<{ plugin: string; handler: string; error: unknown }> = [];
    const { ruleset, match } = fresh({
      ...bundle,
      handlers: {
        ...bundle.handlers,
        actNoop() {
          return {
            get trap(): never {
              throw new Error("ben holds c3");
            },
          };
        },
      },
    });
    const outcome = submit(ruleset, match, { type: "noop", seat: "ann" }, { onPluginError: (r) => reports.push(r) })
      .outcome;
    if (outcome.status !== "voided") throw new Error("expected voided");
    expect(outcome.error).toEqual({
      kind: "kernel",
      code: "HANDLER_ERROR",
      params: { plugin: "toy", handler: "actNoop", reason: "output_threw" },
    });
    expect(reports.map((r) => (r.error as Error).message)).toEqual(["ben holds c3"]);
  });

  test("a plugin cannot rewrite, re-wrap or forge a kernel error", () => {
    const TEXT = "ben holds c3 and c7";
    const variants: Array<[string, (caught: KernelError) => unknown]> = [
      [
        "rewrite",
        (e) => {
          try {
            (e as { code: string }).code = TEXT;
          } catch {}
          try {
            (e as { params: unknown }).params = { note: TEXT };
          } catch {}
          return e;
        },
      ],
      ["forge by constructor", (e) => new (e.constructor as new (...a: unknown[]) => unknown)(TEXT, { note: TEXT })],
      [
        "forge without constructor",
        () => Object.create(KernelError.prototype, { code: { value: TEXT }, params: { value: { note: TEXT } } }),
      ],
    ];
    for (const [name, make] of variants) {
      const bundle = toyPlugin();
      const { ruleset, match } = fresh({
        ...bundle,
        handlers: {
          ...bundle.handlers,
          actNoop(ctx: Ctx) {
            try {
              ctx.op("nope");
            } catch (e) {
              throw make(e as KernelError);
            }
          },
        },
      });
      const outcome = submit(ruleset, match, { type: "noop", seat: "ann" }).outcome;
      if (outcome.status !== "voided") throw new Error(`${name}: expected voided`);
      expect({ name, error: outcome.error }).toEqual({
        name,
        error: { kind: "kernel", code: "UNKNOWN_OP", params: { op: "nope" } },
      });
    }
  });

  test("kernel error instances are frozen and hold only key-shaped data", () => {
    const TEXT = "ben holds c3 and c7";
    const err = new KernelError("UNKNOWN_OP", { op: TEXT, fn: (() => 1) as never, n: 2 });
    expect(Object.isFrozen(err)).toBe(true);
    expect(Object.isFrozen(err.params)).toBe(true);
    expect(err.params).toEqual({ op: null, fn: null, n: 2 });
    expect(err.message.includes("holds")).toBe(false);
    const unknown = new KernelError(TEXT as never, {});
    expect(unknown.code).toBe("INTERNAL_ERROR");
    expect(unknown.message.includes("holds")).toBe(false);
    const rule = new RuleViolation(TEXT, TEXT, { [TEXT]: 1 } as never);
    expect(Object.isFrozen(rule)).toBe(true);
    expect([rule.plugin, rule.code, rule.params, rule.redacted]).toEqual(["", "INVALID_REJECT", {}, true]);
    expect(rule.message.includes("holds")).toBe(false);
  });

  test("toErrorInfo keeps only key-shaped data, whatever object it is given", () => {
    const TEXT = "ben holds c3 and c7";
    expect(toErrorInfo(new RuleViolation("toy", "NOT_YOUR_TURN", { card: "c3", n: 1 }))).toEqual({
      kind: "rule",
      code: "NOT_YOUR_TURN",
      plugin: "toy",
      params: { card: "c3", n: 1 },
    });
    expect(
      toErrorInfo(
        new RuleViolation(TEXT, TEXT, { [TEXT]: 1, list: [TEXT, "ok"], nested: { [TEXT]: true, e: TEXT } } as never),
      ),
    ).toEqual({ kind: "rule", code: "INVALID_REJECT", params: { list: [null, "ok"], nested: { e: null } }, redacted: true });
    const forged = Object.create(KernelError.prototype, { code: { value: TEXT }, params: { value: { note: TEXT } } });
    expect(toErrorInfo(forged)).toEqual({ kind: "kernel", code: "INTERNAL_ERROR", params: { note: null }, redacted: true });
    let reads = 0;
    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          if (++reads > 0) throw new Error(TEXT);
          return [];
        },
      },
    );
    const trap = Object.create(KernelError.prototype, { code: { value: "UNKNOWN_OP" }, params: { value: hostile } });
    expect(toErrorInfo(trap)).toEqual({ kind: "kernel", code: "INTERNAL_ERROR", params: {} });
    const thrownProto = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error(TEXT);
        },
      },
    );
    expect(toErrorInfo(thrownProto)).toEqual({ kind: "kernel", code: "INTERNAL_ERROR", params: {} });
  });

  test("error params are JSON data even when a plugin passes functions, symbols or proxies", () => {
    const TEXT = "ben holds c3 and c7";
    let reads = 0;
    const flaky = new Proxy(
      {},
      {
        ownKeys() {
          reads++;
          throw new Error(TEXT);
        },
      },
    );
    const probes: Array<[string, (ctx: Ctx) => unknown]> = [
      ["store fn", (ctx) => ctx.store(function ben_holds_c3() {} as never)],
      ["op symbol", (ctx) => ctx.op(Symbol(TEXT) as never)],
      ["invoke fn", (ctx) => ctx.invoke("toy", (() => TEXT) as never)],
      ["card toString", (ctx) => ctx.card({ toString: () => TEXT } as never)],
      ["store proxy", (ctx) => ctx.store(flaky as never)],
      [
        "throw proxy",
        () => {
          throw new Proxy(
            {},
            {
              getPrototypeOf() {
                throw new Error(TEXT);
              },
            },
          );
        },
      ],
    ];
    for (const [name, probe] of probes) {
      reads = 0;
      const bundle = toyPlugin();
      const { ruleset, match } = fresh({
        ...bundle,
        handlers: {
          ...bundle.handlers,
          actNoop(ctx: Ctx) {
            probe(ctx);
          },
        },
      });
      let outcome: unknown;
      expect(() => {
        outcome = submit(ruleset, match, { type: "noop", seat: "ann" }).outcome;
      }).not.toThrow();
      expect({ name, status: (outcome as { status: string }).status }).toEqual({ name, status: "voided" });
      expect({ name, nonJson: nonJsonPaths(outcome) }).toEqual({ name, nonJson: [] });
      expect({ name, text: JSON.stringify(outcome).includes("holds") }).toEqual({ name, text: false });
    }
  });

  test("a forged suspension never becomes a pending choice", () => {
    const TEXT = "ben holds c3 and c7";
    const spec = { seat: "ann", prompt: TEXT, params: {}, options: [{ id: TEXT, enabled: true }], min: 1, max: 1, index: 0 };
    let Forge: (new (choice: unknown) => unknown) | null = null;
    const bundle = toyPlugin();
    const { ruleset, match } = fresh({
      ...bundle,
      handlers: {
        ...bundle.handlers,
        // Rethrown directly from the handler.
        actDeal(ctx: Ctx, action: { seat: string }) {
          try {
            ctx.choose({ seat: action.seat, prompt: "toy.any", options: [{ id: "ok" }], min: 1, max: 1 });
          } catch (s) {
            Forge = (s as object).constructor as typeof Forge;
            throw new Forge!(spec);
          }
        },
        // Thrown from inside a kernel capability, while it coerces an argument.
        actNoop(ctx: Ctx) {
          ctx.card({
            toString() {
              throw new Forge!(spec);
            },
          } as never);
        },
      },
    });
    const expected = {
      deal: { plugin: "toy", handler: "actDeal", reason: "threw" },
      noop: { plugin: "toy", handler: "ctx", reason: "argument_threw" },
    };
    for (const type of ["deal", "noop"] as const) {
      if (type === "noop") expect(Forge).not.toBeNull();
      const outcome = submit(ruleset, match, { type, seat: "ann" }).outcome;
      expect({ type, outcome }).toEqual({
        type,
        outcome: voidedOf({ kind: "kernel", code: "HANDLER_ERROR", params: expected[type] }) as never,
      });
    }
  });

  test("an exception plugin code raises inside a capability is a handler error reported to the host", () => {
    const thrown = new Error("ben holds c3");
    const bundle = toyPlugin();
    const reports: Array<{ plugin: string; handler: string; error: unknown }> = [];
    const { ruleset, match } = fresh({
      ...bundle,
      handlers: {
        ...bundle.handlers,
        actNoop(ctx: Ctx) {
          ctx.card({
            toString() {
              throw thrown;
            },
          } as never);
        },
      },
    });
    const outcome = submit(ruleset, match, { type: "noop", seat: "ann" }, { onPluginError: (r) => reports.push(r) })
      .outcome;
    if (outcome.status !== "voided") throw new Error("expected voided");
    expect(outcome.error).toEqual({
      kind: "kernel",
      code: "HANDLER_ERROR",
      params: { plugin: "toy", handler: "ctx", reason: "argument_threw" },
    });
    expect(reports).toEqual([{ plugin: "toy", handler: "ctx", error: thrown }]);
  });

  test("startMatch and matchLegal throw errors without plugin text", () => {
    const TEXT = "ben holds c3 and c7";
    const thrownBy = (fn: () => unknown): unknown => {
      try {
        fn();
      } catch (err) {
        return err;
      }
      throw new Error("expected a throw");
    };
    const leaks = (err: unknown): boolean =>
      String(err).includes("holds") ||
      (err as Error).message.includes("holds") ||
      JSON.stringify((err as KernelError).params).includes("holds");
    const bundle = toyPlugin();
    // An object that passes `instanceof KernelError` without running its constructor.
    const forged = () =>
      Object.create(KernelError.prototype, {
        code: { value: TEXT },
        params: { value: { note: TEXT } },
        message: { value: TEXT },
      });
    const viaCapability = (ctx: Ctx) =>
      ctx.card({
        toString() {
          throw forged();
        },
      } as never);
    const setups: Array<(ctx: Ctx) => void> = [
      (ctx) => ctx.op(TEXT),
      viaCapability,
      () => {
        throw new Proxy(
          {},
          {
            getPrototypeOf() {
              throw new Error(TEXT);
            },
          },
        );
      },
    ];
    for (const setup of setups) {
      const ruleset = loadRuleset([{ ...bundle, handlers: { ...bundle.handlers, setup } }]);
      const err = thrownBy(() => startMatch(ruleset, { matchId: "m", seats, seed: 1 }));
      expect(err).toBeInstanceOf(KernelError);
      expect(leaks(err)).toBe(false);
    }
    for (const legal of [(ctx: Ctx) => ctx.store(TEXT), viaCapability]) {
      const legalFails = loadRuleset([{ ...bundle, handlers: { ...bundle.handlers, legal } }]);
      const { match } = startMatch(legalFails, { matchId: "m", seats, seed: 1 });
      const err = thrownBy(() => matchLegal(legalFails, match, "ann"));
      expect(err).toBeInstanceOf(KernelError);
      expect(leaks(err)).toBe(false);
    }
  });

  test("a handler output that is not JSON is a data-boundary error, not a plugin exception", () => {
    const bundle = toyPlugin();
    const reports: unknown[] = [];
    const { ruleset, match } = fresh({
      ...bundle,
      handlers: {
        ...bundle.handlers,
        actNoop() {
          return { f: () => 1 };
        },
      },
    });
    const outcome = submit(ruleset, match, { type: "noop", seat: "ann" }, { onPluginError: (r) => reports.push(r) })
      .outcome;
    if (outcome.status !== "voided") throw new Error("expected voided");
    expect(outcome.error.code).toBe("DATA_BOUNDARY");
    expect(reports).toEqual([]);
  });

  test("a data-boundary error raised by a primitive keeps its kernel code and is not a plugin exception", () => {
    const fn = () => 1;
    const probes: Array<[string, (ctx: OpCtx) => void]> = [
      ["store_value", (ctx) => ctx.setStore("secret", fn as never, "ann")],
      ["attr_value", (ctx) => ctx.setAttr({ zone: "table", seat: "ann", key: "main" }, "flag", fn as never)],
      ["winners", (ctx) => ctx.finish([fn] as never, "done")],
    ];
    for (const [where, probe] of probes) {
      const bundle = toyPlugin();
      const reports: unknown[] = [];
      const { ruleset, match } = fresh({
        ...bundle,
        manifest: { ...bundle.manifest, ops: [...bundle.manifest.ops!, { id: "probe", handler: "opProbe" }] },
        handlers: {
          ...bundle.handlers,
          opProbe(ctx: OpCtx) {
            probe(ctx);
          },
          actNoop(ctx: Ctx) {
            ctx.op("probe");
          },
        },
      });
      const outcome = submit(ruleset, match, { type: "noop", seat: "ann" }, { onPluginError: (r) => reports.push(r) })
        .outcome;
      if (outcome.status !== "voided") throw new Error(`${where}: expected voided`);
      expect({ where, code: outcome.error.code, at: outcome.error.params.where }).toEqual({
        where,
        code: "DATA_BOUNDARY",
        at: where,
      });
      expect({ where, reports }).toEqual({ where, reports: [] });
    }
  });

  test("a signal issued in an earlier run is refused in a later one", () => {
    let stale: unknown = null;
    const bundle = toyPlugin();
    const smuggle = (ctx: Ctx) =>
      ctx.card({
        toString() {
          throw stale;
        },
      } as never);
    const plugin: PluginBundle = {
      ...bundle,
      manifest: { ...bundle.manifest, ops: [...bundle.manifest.ops!, { id: "end", handler: "opEnd" }] },
      handlers: {
        ...bundle.handlers,
        opEnd(ctx: OpCtx) {
          try {
            ctx.finish(["ann"], "done");
          } catch (signal) {
            stale = signal;
            throw signal;
          }
        },
        actDeal(ctx: Ctx, action: { seat: string }) {
          try {
            ctx.choose({ seat: action.seat, prompt: "toy.any", options: [{ id: "ok" }], min: 1, max: 1 });
          } catch (signal) {
            stale = signal;
            throw signal;
          }
        },
        actNoop(ctx: Ctx, action: { seat: string; end?: boolean }) {
          if (action.end) ctx.op("end");
          else smuggle(ctx);
        },
      },
    };
    const smuggled = { kind: "kernel", code: "HANDLER_ERROR", params: { plugin: "toy", handler: "ctx", reason: "argument_threw" } };
    // A suspension from an earlier run.
    const first = fresh(plugin);
    expect(submit(first.ruleset, first.match, { type: "deal", seat: "ann" }).outcome.status).toBe("pending");
    expect(stale).not.toBeNull();
    const later = fresh(plugin);
    const afterSuspend = submit(later.ruleset, later.match, { type: "noop", seat: "ann" }).outcome;
    expect(afterSuspend).toEqual(voidedOf(smuggled) as never);
    // A match end from an earlier run.
    const ended = fresh(plugin);
    expect(submit(ended.ruleset, ended.match, { type: "noop", seat: "ann", end: true }).outcome.status).toBe("committed");
    expect(stale).not.toBeNull();
    const again = fresh(plugin);
    const afterEnd = submit(again.ruleset, again.match, { type: "noop", seat: "ann" }).outcome;
    expect(afterEnd).toEqual(voidedOf(smuggled) as never);
  });

  test("a fault swallowed while the handler output is read still fails the action", () => {
    const bundle = toyPlugin();
    const { ruleset, match } = fresh({
      ...bundle,
      handlers: {
        ...bundle.handlers,
        actNoop(ctx: Ctx) {
          return {
            get x() {
              try {
                ctx.card("nope");
              } catch {}
              return 1;
            },
          };
        },
      },
    });
    const outcome = submit(ruleset, match, { type: "noop", seat: "ann" }).outcome;
    expect(outcome).toEqual(
      voidedOf({ kind: "kernel", code: "UNKNOWN_CARD", params: { card: "nope" } }) as never,
    );
  });

  test("host-facing copies keep the redaction flag; absent params are not redactions", () => {
    const bundle = toyPlugin();
    const ruleset = loadRuleset([
      { ...bundle, handlers: { ...bundle.handlers, setup: (ctx: Ctx) => ctx.op("free text op") } },
    ]);
    let thrown: unknown = null;
    try {
      startMatch(ruleset, { matchId: "m", seats, seed: 1 });
    } catch (err) {
      thrown = err;
    }
    expect((thrown as KernelError).redacted).toBe(true);
    expect(toErrorInfo(thrown).redacted).toBe(true);
    const absent = new KernelError("UNKNOWN_OP", { op: undefined as never, list: [undefined as never] });
    expect([absent.params, absent.redacted]).toEqual([{ list: [null] }, false]);
  });

  test("an engine API mismatch reports the wanted version as numbers", () => {
    const bundle = toyPlugin();
    let thrown: unknown = null;
    try {
      loadRuleset([{ ...bundle, manifest: { ...bundle.manifest, engineApi: "^9.0" } }]);
    } catch (err) {
      thrown = err;
    }
    expect((thrown as KernelError).params).toEqual({
      reason: "engine_api_mismatch",
      plugin: "toy",
      wantedMajor: 9,
      wantedMinor: 0,
      kernel: "0.1.0",
    });
  });

  test("a kernel error or rule violation built by plugin code is a plugin exception, wherever it is thrown", () => {
    let kept: unknown = null;
    const throwing = (make: () => unknown) => (ctx: Ctx) =>
      ctx.card({
        toString() {
          throw make();
        },
      } as never);
    const argumentThrew = { plugin: "toy", handler: "ctx", reason: "argument_threw" };
    const probes: Array<[string, (ctx: Ctx) => unknown, Record<string, string>]> = [
      ["constructed KernelError", throwing(() => new KernelError("MATCH_FINISHED", { by: "plugin" })), argumentThrew],
      ["constructed RuleViolation", throwing(() => new RuleViolation("base", "NOT_YOUR_TURN", {})), argumentThrew],
      [
        "constructed KernelError in an output getter",
        () => ({
          get x(): never {
            throw new KernelError("BUDGET_EXCEEDED", { budget: "ops" });
          },
        }),
        { plugin: "toy", handler: "actNoop", reason: "output_threw" },
      ],
      ["genuine error kept from an earlier run", throwing(() => kept), argumentThrew],
    ];
    const bundle = toyPlugin();
    for (const [name, probe, params] of probes) {
      const plugin: PluginBundle = {
        ...bundle,
        handlers: {
          ...bundle.handlers,
          actDeal(ctx: Ctx) {
            try {
              ctx.card("nope");
            } catch (err) {
              kept = err;
              throw err;
            }
          },
          actNoop: probe,
        },
      };
      const earlier = fresh(plugin);
      expect(submit(earlier.ruleset, earlier.match, { type: "deal", seat: "ann" }).outcome.status).toBe("voided");
      expect(kept).toBeInstanceOf(KernelError);
      const reports: unknown[] = [];
      const { ruleset, match } = fresh(plugin);
      const outcome = submit(ruleset, match, { type: "noop", seat: "ann" }, { onPluginError: (r) => reports.push(r) })
        .outcome;
      expect({ name, outcome }).toEqual({
        name,
        outcome: voidedOf({ kind: "kernel", code: "HANDLER_ERROR", params }) as never,
      });
      expect({ name, reports: reports.length }).toEqual({ name, reports: 1 });
    }
  });

  test("a plugin cannot change the pending choice by editing the suspension it caught", () => {
    const TEXT = "ben holds c3 and c7";
    const edits: Array<[string, (signal: { choice: Record<string, unknown> }) => void]> = [
      ["prompt string", (s) => void (s.choice.prompt = TEXT)],
      ["option id", (s) => void ((s.choice.options as Array<{ id: string }>)[0]!.id = TEXT)],
      [
        "throwing getter",
        (s) =>
          void ((s as { choice: unknown }).choice = {
            get prompt(): never {
              throw new Error(TEXT);
            },
          }),
      ],
    ];
    for (const [name, edit] of edits) {
      const bundle = toyPlugin();
      const { ruleset, match } = fresh({
        ...bundle,
        handlers: {
          ...bundle.handlers,
          actDeal(ctx: Ctx, action: { seat: string }) {
            try {
              ctx.choose({ seat: action.seat, prompt: "toy.any", options: [{ id: "ok" }], min: 1, max: 1 });
            } catch (signal) {
              try {
                edit(signal as never);
              } catch {}
              throw signal;
            }
          },
        },
      });
      let step: ReturnType<typeof submit> | null = null;
      expect(() => {
        step = submit(ruleset, match, { type: "deal", seat: "ann" });
      }).not.toThrow();
      const { outcome, match: after } = step!;
      expect({ name, status: outcome.status }).toEqual({ name, status: "pending" });
      expect({ name, text: JSON.stringify(outcome).includes("holds") }).toEqual({ name, text: false });
      expect({ name, text: JSON.stringify(matchView(ruleset, after, "ben")).includes("holds") }).toEqual({
        name,
        text: false,
      });
    }
  });

  test("a kernel error thrown directly by a handler before any fault is still a plugin exception", () => {
    const bundle = toyPlugin();
    const reports: unknown[] = [];
    const { ruleset, match } = fresh({
      ...bundle,
      handlers: {
        ...bundle.handlers,
        actNoop() {
          throw new KernelError("MATCH_FINISHED", {});
        },
      },
    });
    const outcome = submit(ruleset, match, { type: "noop", seat: "ann" }, { onPluginError: (r) => reports.push(r) })
      .outcome;
    expect(outcome).toEqual(
      voidedOf({ kind: "kernel", code: "HANDLER_ERROR", params: { plugin: "toy", handler: "actNoop", reason: "threw" } }) as never,
    );
    expect(reports).toHaveLength(1);
  });

  test("after a caught kernel fault, the plugin's own exception still reaches the hook", () => {
    const bundle = toyPlugin();
    const own = new Error("own");
    const reports: Array<{ error: unknown }> = [];
    const { ruleset, match } = fresh({
      ...bundle,
      handlers: {
        ...bundle.handlers,
        actNoop(ctx: Ctx) {
          try {
            ctx.card("nope");
          } catch {
            throw own;
          }
        },
      },
    });
    const outcome = submit(ruleset, match, { type: "noop", seat: "ann" }, { onPluginError: (r) => reports.push(r) })
      .outcome;
    expect(outcome).toEqual(
      voidedOf({ kind: "kernel", code: "UNKNOWN_CARD", params: { card: "nope" } }) as never,
    );
    expect(reports.map((r) => r.error)).toEqual([own]);
  });

  test("toErrorInfo re-checks a rule violation that skipped its constructor", () => {
    const TEXT = "ben holds c3 and c7";
    const forged = Object.create(RuleViolation.prototype, {
      plugin: { value: "toy" },
      code: { value: TEXT },
      params: { value: { [TEXT]: 1, ok: TEXT } },
    });
    expect(toErrorInfo(forged)).toEqual({
      kind: "rule",
      code: "INVALID_REJECT",
      plugin: "toy",
      params: { ok: null },
      redacted: true,
    });
  });

  test("frozen results are typed read-only", () => {
    const { ruleset, match } = fresh();
    const step = submit(ruleset, match, { type: "noop", seat: "ann" });
    // Never called: the assertions are the ts-expect-error lines, checked by `bun run typecheck`.
    const mutate = () => {
      if (step.outcome.status === "committed") {
        // @ts-expect-error outcome events are frozen
        step.outcome.events.push(step.outcome.events[0]!);
      }
      if (step.match.open) {
        // @ts-expect-error open answers are frozen
        step.match.open.answers.push([]);
        // @ts-expect-error the preview state is frozen
        step.match.open.previewState.version = 9;
      }
      const info = toErrorInfo(new KernelError("UNKNOWN_OP", { op: "x" }));
      // @ts-expect-error error params are frozen
      info.params.extra = 1;
      const err = new KernelError("NONDETERMINISM", { stack: ["a"] });
      // @ts-expect-error kernel error params are frozen
      err.params.stack = [];
      if (step.outcome.status === "committed") {
        // @ts-expect-error notices are frozen
        step.outcome.notices[0]!.type = "resolution_voided";
        const redacted = redactEvent(step.outcome.events[0]!, "ann");
        if (redacted) {
          // @ts-expect-error redacted events share frozen objects with the event
          redacted.type = "finish";
        }
      }
      const started = startMatch(ruleset, { matchId: "m", seats, seed: 1 });
      // @ts-expect-error startMatch events are frozen
      started.events.pop();
      const created = createMatch(ruleset, { matchId: "m", seats, seed: 1 });
      // @ts-expect-error createMatch event elements are frozen
      created.events[0]!.seq = 0;
      const result = resolve(ruleset, match.committed, { type: "noop", seat: "ann" });
      if (result.kind === "needs") {
        // @ts-expect-error the pending choice is frozen
        result.choice.options.push({ id: "x", enabled: true });
        // @ts-expect-error preview events are frozen
        result.previewEvents[0]!.seq = 0;
      }
      if (result.kind === "done") {
        // @ts-expect-error committed events are frozen
        result.events[0]!.seq = 0;
        // @ts-expect-error committed choices are frozen
        result.choices[0]!.min = 0;
      }
      if (result.kind === "needs") {
        // @ts-expect-error earlier choices are frozen
        result.choices[0]!.min = 0;
      }
      const notice = {} as Notice;
      // @ts-expect-error the exported Notice type is frozen
      notice.type = "resolution_voided";
      const rule = new RuleViolation("toy", "OK", {});
      // @ts-expect-error rule violation params are frozen
      rule.params.extra = 1;
      // @ts-expect-error error instances are frozen, inherited fields included
      err.message = "x";
      // @ts-expect-error error instances are frozen, inherited fields included
      err.name = "x";
      // @ts-expect-error error instances are frozen, inherited fields included
      err.stack = "x";
      // @ts-expect-error error instances are frozen, inherited fields included
      err.cause = "x";
      // @ts-expect-error error instances are frozen, inherited fields included
      rule.message = "x";
      // @ts-expect-error error instances are frozen, inherited fields included
      rule.name = "x";
      // @ts-expect-error error instances are frozen, inherited fields included
      rule.stack = "x";
      // @ts-expect-error error instances are frozen, inherited fields included
      rule.cause = "x";
    };
    expect(typeof mutate).toBe("function");
  });

  test("the match API never freezes objects the caller passed in", () => {
    const bundle = toyPlugin();
    const { ruleset, match } = fresh({
      ...bundle,
      handlers: {
        ...bundle.handlers,
        // Three decisions, so an answer re-pends and builds a new open record
        // that carries earlier answers.
        actDeal(ctx: Ctx, action: { seat: string }) {
          for (let i = 0; i < 3; i++) {
            ctx.choose({ seat: action.seat, prompt: "toy.any", options: [{ id: "ok" }], min: 1, max: 1 });
          }
        },
      },
    });
    const opened = submit(ruleset, match, { type: "deal", seat: "ann" });
    expect(opened.outcome.status).toBe("pending");
    for (const step of ["rejected submit", "answer"] as const) {
      const thawed = JSON.parse(JSON.stringify(opened.match)) as typeof opened.match;
      if (step === "rejected submit") {
        expect(submit(ruleset, thawed, { type: "noop", seat: "ann" }).outcome.status).toBe("rejected");
      } else {
        expect(answer(ruleset, thawed, "ann", ["ok"]).outcome.status).toBe("pending");
      }
      expect({ step, frozen: [Object.isFrozen(thawed.open), Object.isFrozen(thawed.open!.action)] }).toEqual({
        step,
        frozen: [false, false],
      });
    }
    // An answer on a record that already holds answers: neither those nor the new one are frozen.
    const second = answer(ruleset, opened.match, "ann", ["ok"]);
    const thawed = JSON.parse(JSON.stringify(second.match)) as typeof second.match;
    const selected = ["ok"];
    expect(answer(ruleset, thawed, "ann", selected).outcome.status).toBe("pending");
    expect([Object.isFrozen(thawed.open!.answers[0]), Object.isFrozen(selected)]).toEqual([false, false]);
  });

  test("a context kept past its run is a plugin exception, wherever it is used", () => {
    let kept: Ctx | null = null;
    let keptOp: OpCtx | null = null;
    const bundle = toyPlugin();
    // Both stale checks: the capability guard and the primitive guard.
    const stale: Array<[string, () => unknown]> = [
      ["capability", () => kept!.seats()],
      ["primitive", () => keptOp!.randomInt(3)],
    ];
    const cases: Array<[string, (ctx: Ctx) => unknown, Record<string, string>]> = stale.flatMap(([via, useKept]) => [
      [`${via} thrown by the handler`, () => useKept(), { plugin: "toy", handler: "actNoop", reason: "threw" }],
      [
        `${via} inside a capability`,
        (ctx: Ctx) => ctx.card({ toString: () => String(useKept()) } as never),
        { plugin: "toy", handler: "ctx", reason: "argument_threw" },
      ],
      [
        `${via} inside an output getter`,
        () => ({
          get x() {
            return useKept();
          },
        }),
        { plugin: "toy", handler: "actNoop", reason: "output_threw" },
      ],
    ]);
    for (const [name, probe, params] of cases) {
      const plugin: PluginBundle = {
        ...bundle,
        manifest: { ...bundle.manifest, ops: [...bundle.manifest.ops!, { id: "grab", handler: "opGrab" }] },
        handlers: {
          ...bundle.handlers,
          opGrab(ctx: OpCtx) {
            keptOp = ctx;
          },
          actDeal(ctx: Ctx) {
            kept = ctx;
            ctx.op("grab");
          },
          actNoop: probe,
        },
      };
      const earlier = fresh(plugin);
      submit(earlier.ruleset, earlier.match, { type: "deal", seat: "ann" });
      expect([kept === null, keptOp === null]).toEqual([false, false]);
      const reports: Array<{ error: unknown }> = [];
      const { ruleset, match } = fresh(plugin);
      const outcome = submit(ruleset, match, { type: "noop", seat: "ann" }, { onPluginError: (r) => reports.push(r) })
        .outcome;
      expect({ name, outcome }).toEqual({
        name,
        outcome: voidedOf({ kind: "kernel", code: "HANDLER_ERROR", params }) as never,
      });
      expect({ name, reported: reports.map((r) => (r.error as KernelError).code) }).toEqual({
        name,
        reported: ["STALE_CONTEXT"],
      });
    }
  });

  test("cloneData only accepts plain arrays and never calls their methods", () => {
    const sneaky = Object.assign([1, 2], { map: () => () => "smuggled" });
    const copy = cloneData(sneaky as unknown as number[], "probe");
    expect(copy).toEqual([1, 2]);
    expect(Object.getPrototypeOf(copy)).toBe(Array.prototype);
    expect(Object.hasOwn(copy, "map")).toBe(false);
    const protoKey = cloneData(JSON.parse('{"__proto__": {"x": 1}}') as Record<string, unknown>, "probe");
    expect([Object.getPrototypeOf(protoKey) === Object.prototype, Object.hasOwn(protoKey, "__proto__")]).toEqual([
      true,
      true,
    ]);
    class Sub extends Array<number> {}
    const sub = new Sub();
    sub.push(1);
    expect(() => cloneData(sub, "probe")).toThrow(KernelError);
  });

  test("error redaction covers replaced codes, flags passed through, and size limits", () => {
    const TEXT = "ben holds c3";
    expect(new KernelError(TEXT as never, {}).redacted).toBe(true);
    expect(new RuleViolation(TEXT, "OK", {}).redacted).toBe(true);
    expect(new RuleViolation("toy", TEXT, {}).redacted).toBe(true);
    expect(new RuleViolation("toy", "OK", {}).redacted).toBe(false);
    expect(toErrorInfo(new RuleViolation("toy", "OK", {}, { redacted: true })).redacted).toBe(true);
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 10; i++) deep = { d: deep };
    const nested = new KernelError("UNKNOWN_OP", deep as never);
    expect(nested.redacted).toBe(true);
    expect(JSON.stringify(nested.params).includes("leaf")).toBe(false);
    const wide = new KernelError("UNKNOWN_OP", { list: Array.from({ length: 5000 }, () => 1) });
    expect([wide.params, wide.redacted]).toEqual([{ list: null }, true]);
  });

  test("error descriptions are frozen, including the fallback", () => {
    expect(Object.isFrozen(toErrorInfo(new KernelError("UNKNOWN_OP", { op: "x" })))).toBe(true);
    const fallback = toErrorInfo("anything");
    expect([Object.isFrozen(fallback), Object.isFrozen(fallback.params)]).toEqual([true, true]);
  });

  test("an unexpected error maps to INTERNAL_ERROR with no text", () => {
    expect(toErrorInfo(new Error("ben holds c3"))).toEqual({ kind: "kernel", code: "INTERNAL_ERROR", params: {} });
    expect(toErrorInfo("ben holds c3")).toEqual({ kind: "kernel", code: "INTERNAL_ERROR", params: {} });
  });

  test("setup and legal-action handlers report plugin exceptions to the host hook too", () => {
    const bundle = toyPlugin();
    const failing: PluginBundle = {
      ...bundle,
      handlers: {
        ...bundle.handlers,
        legal() {
          throw new Error("ben holds c3");
        },
      },
    };
    const ruleset = loadRuleset([failing]);
    const reports: unknown[] = [];
    const { match } = startMatch(ruleset, { matchId: "m", seats, seed: 1 }, { onPluginError: (r) => reports.push(r) });
    let thrown: unknown = null;
    try {
      matchLegal(ruleset, match, "ann", { onPluginError: (r) => reports.push(r) });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(KernelError);
    expect((thrown as KernelError).params).toEqual({ plugin: "toy", handler: "legal", reason: "threw" });
    expect(reports).toHaveLength(1);

    const setupFails: PluginBundle = {
      ...bundle,
      handlers: {
        ...bundle.handlers,
        setup() {
          throw new Error("ben holds c3");
        },
      },
    };
    const setupReports: unknown[] = [];
    expect(() =>
      startMatch(loadRuleset([setupFails]), { matchId: "m", seats, seed: 1 }, { onPluginError: (r) => setupReports.push(r) }),
    ).toThrow(KernelError);
    expect(setupReports).toHaveLength(1);
  });

  test("prompts are keys, not free text", () => {
    const bundle = toyPlugin();
    const chatty: PluginBundle = {
      ...bundle,
      handlers: {
        ...bundle.handlers,
        actNoop(ctx: Ctx, action: { seat: string }) {
          ctx.choose({ seat: action.seat, prompt: "Your opponent holds c3", options: [{ id: "ok" }], min: 1, max: 1 });
        },
      },
    };
    const { ruleset, match } = fresh(chatty);
    const step = submit(ruleset, match, { type: "noop", seat: "ann" });
    expect(step.outcome.status).toBe("voided");
    if (step.outcome.status === "voided") {
      expect(step.outcome.error.code).toBe("INVALID_CHOICE_SPEC");
      expect(step.outcome.error.params.reason).toBe("prompt");
    }
  });

  test("state changes only through ops: a primitive used outside its op is refused", () => {
    let stash: OpCtx | null = null;
    const bundle = toyPlugin();
    const sneaky: PluginBundle = {
      ...bundle,
      manifest: { ...bundle.manifest, ops: [...bundle.manifest.ops!, { id: "grab", handler: "opGrab" }] },
      handlers: {
        ...bundle.handlers,
        opGrab(ctx: OpCtx) {
          stash = ctx;
        },
        actNoop(ctx: Ctx, action: { seat: string }) {
          ctx.op("grab");
          stash!.setStore("round", 99);
          void action;
        },
      },
    };
    const { ruleset, match } = fresh(sneaky);
    const step = submit(ruleset, match, { type: "noop", seat: "ann" });
    expect(step.outcome.status).toBe("voided");
    if (step.outcome.status === "voided") expect(step.outcome.error.code).toBe("PRIMITIVE_OUTSIDE_OP");
  });

  test("legal-action queries are read-only", () => {
    const bundle = toyPlugin();
    const writer: PluginBundle = {
      ...bundle,
      handlers: {
        ...bundle.handlers,
        legal(ctx: Ctx) {
          ctx.op("note", { seat: "ann", value: "x" });
          return [];
        },
      },
    };
    const ruleset = loadRuleset([writer]);
    const { state } = createMatch(ruleset, { matchId: "m", seats, seed: 1 });
    expect(() => legalActions(ruleset, state, "ann")).toThrow(/OP_NOT_ALLOWED/);
  });

  test("spawn and move validate `at` as 'top' or 'bottom' with KernelError (no free text, no plugin error report)", () => {
    const TEXT = "ben holds c3 and c7";
    const badPositions: unknown[] = [TEXT, "", "middle", 1, null, Symbol("at")];
    for (const primitive of ["spawn", "move"] as const) {
      for (const bad of badPositions) {
        const bundle = toyPlugin();
        const extraCards = primitive === "spawn" ? [{ id: "extra", age: 1 }] : [];
        const { ruleset, match } = fresh({
          ...bundle,
          cards: [...(bundle.cards ?? []), ...extraCards],
          manifest: {
            ...bundle.manifest,
            ops: [...(bundle.manifest.ops ?? []), { id: "badPos", handler: "opBadPos" }],
          },
          handlers: {
            ...bundle.handlers,
            opBadPos(ctx: OpCtx) {
              if (primitive === "spawn") {
                ctx.spawn("extra", { zone: "pool" }, bad as never);
              } else {
                const card = ctx.pile({ zone: "pool" }).cards[0]!;
                ctx.move(card, { zone: "pool" }, { zone: "hand", seat: "ann" }, bad as never);
              }
            },
            actNoop(ctx: Ctx) {
              ctx.op("badPos");
            },
          },
        });
        const reported: unknown[] = [];
        const before = hashData(match.committed);
        const step = submit(ruleset, match, { type: "noop", seat: "ann" }, { onPluginError: (r) => reported.push(r) });
        expect(step.outcome).toEqual(
          voidedOf({ kind: "kernel", code: "INVALID_ARGUMENT", params: { primitive, arg: "at" } }) as never,
        );
        expect(reported).toEqual([]);
        expect(hashData(step.match.committed)).toBe(before);
        expect(JSON.stringify(step.outcome).includes("holds")).toBe(false);
      }
    }
  });

  test("randomInt rejects non-positive or non-integer bounds with INVALID_ARGUMENT (not argument_threw)", () => {
    for (const bad of [0, -3, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "2" as unknown as number]) {
      const bundle = toyPlugin();
      const { ruleset, match } = fresh({
        ...bundle,
        manifest: {
          ...bundle.manifest,
          ops: [...(bundle.manifest.ops ?? []), { id: "badRand", handler: "opBadRand" }],
        },
        handlers: {
          ...bundle.handlers,
          opBadRand(ctx: OpCtx) {
            ctx.randomInt(bad);
          },
          actNoop(ctx: Ctx) {
            ctx.op("badRand");
          },
        },
      });
      const reported: unknown[] = [];
      const step = submit(ruleset, match, { type: "noop", seat: "ann" }, { onPluginError: (r) => reported.push(r) });
      expect(step.outcome).toEqual(
        voidedOf({ kind: "kernel", code: "INVALID_ARGUMENT", params: { primitive: "randomInt", arg: "maxExclusive" } }) as never,
      );
      expect(reported).toEqual([]);
    }
  });

  test("inherited Object.prototype names are refused by hasHandler, invoke, and setAttr", () => {
    for (const key of ["constructor", "toString", "hasOwnProperty"]) {
      const bundle = toyPlugin();
      const seen: boolean[] = [];
      const { ruleset, match } = fresh({
        ...bundle,
        manifest: {
          ...bundle.manifest,
          ops: [...(bundle.manifest.ops ?? []), { id: "badAttr", handler: "opBadAttr" }],
        },
        handlers: {
          ...bundle.handlers,
          opBadAttr(ctx: OpCtx) {
            ctx.setAttr({ zone: "table", seat: "ann", key: "main" }, key, "evil");
          },
          actNoop(ctx: Ctx, action: { seat: string; mode?: string }) {
            seen.push(ctx.hasHandler("toy", key));
            if (action.mode === "invoke") ctx.invoke("toy", key);
            if (action.mode === "attr") ctx.op("badAttr");
          },
        },
      });

      const inv = submit(ruleset, match, { type: "noop", seat: "ann", mode: "invoke" });
      expect(seen).toEqual([false]);
      expect(inv.outcome).toEqual(
        voidedOf({ kind: "kernel", code: "UNKNOWN_HANDLER", params: { plugin: "toy", handler: key } }) as never,
      );

      const attr = submit(ruleset, match, { type: "noop", seat: "ann", mode: "attr" });
      expect(attr.outcome).toEqual(
        voidedOf({ kind: "kernel", code: "UNKNOWN_ATTR", params: { zone: "table", name: key } }) as never,
      );
    }
  });

  test("errors minted by external or nested kernel calls during a run are never trusted by the outer run", () => {
    const outer = toyPlugin();
    const otherRuleset = loadRuleset([toyPlugin()]);

    const mintExternal = (source: string): never => {
      switch (source) {
        case "cloneData":
          cloneData(Symbol("x"), "spoofed_where");
          throw new Error("unreachable");
        case "loadRuleset":
          loadRuleset([{ ...toyPlugin(), manifest: { ...toyPlugin().manifest, id: "bad id" } }]);
          throw new Error("unreachable");
        case "createMatch":
          createMatch(otherRuleset, { matchId: "", seats, seed: 1 });
          throw new Error("unreachable");
        case "nestedResolve": {
          // Capture a genuine KernelError minted inside a nested run.
          let captured: unknown = null;
          const nestedBundle: PluginBundle = {
            ...toyPlugin(),
            handlers: {
              ...toyPlugin().handlers,
              actNoop(ctx: Ctx) {
                try {
                  ctx.op("no_such_op");
                } catch (err) {
                  captured = err;
                  throw err;
                }
              },
            },
          };
          const nestedRuleset = loadRuleset([nestedBundle]);
          const nestedStart = startMatch(nestedRuleset, { matchId: "nested", seats, seed: 1 });
          resolve(nestedRuleset, nestedStart.match.committed, { type: "noop", seat: "ann" });
          throw captured;
        }
        case "nestedSubmit": {
          let captured: unknown = null;
          const nestedBundle: PluginBundle = {
            ...toyPlugin(),
            handlers: {
              ...toyPlugin().handlers,
              actNoop(ctx: Ctx) {
                try {
                  ctx.reject("SPOOF_RULE", { note: "ok" });
                } catch (err) {
                  captured = err;
                  throw err;
                }
              },
            },
          };
          const nestedRuleset = loadRuleset([nestedBundle]);
          const nestedStart = startMatch(nestedRuleset, { matchId: "nested2", seats, seed: 2 });
          submit(nestedRuleset, nestedStart.match, { type: "noop", seat: "ann" });
          throw captured;
        }
        default:
          throw new Error("unknown source");
      }
    };

    for (const source of ["cloneData", "loadRuleset", "createMatch", "nestedResolve", "nestedSubmit"] as const) {
      for (const via of ["direct", "argGetter", "outputGetter"] as const) {
        const { ruleset, match } = fresh({
          ...outer,
          handlers: {
            ...outer.handlers,
            actNoop(ctx: Ctx) {
              if (via === "direct") mintExternal(source);
              if (via === "argGetter") {
                ctx.card({
                  toString() {
                    mintExternal(source);
                  },
                } as never);
              }
              if (via === "outputGetter") {
                return {
                  get x() {
                    return mintExternal(source);
                  },
                };
              }
              return null;
            },
          },
        });
        const reported: unknown[] = [];
        const step = submit(ruleset, match, { type: "noop", seat: "ann" }, { onPluginError: (r) => reported.push(r) });
        const expected =
          via === "direct"
            ? { plugin: "toy", handler: "actNoop", reason: "threw" }
            : via === "argGetter"
              ? { plugin: "toy", handler: "ctx", reason: "argument_threw" }
              : { plugin: "toy", handler: "actNoop", reason: "output_threw" };
        expect({ source, via, outcome: step.outcome }).toEqual({
          source,
          via,
          outcome: voidedOf({ kind: "kernel", code: "HANDLER_ERROR", params: expected }) as never,
        });
        expect({ source, via, reportedCount: reported.length }).toEqual({ source, via, reportedCount: 1 });
      }
    }
  });
});

describe("visibility: declared per zone, default-deny, redacted in the kernel", () => {
  test("a seat sees its own hand, counts of others, and nothing of hidden zones", () => {
    const { ruleset, match } = fresh();
    const opened = submit(ruleset, match, { type: "deal", seat: "ann" }).match;

    const annView = matchView(ruleset, opened, "ann");
    const benView = matchView(ruleset, opened, "ben");
    const annHand = annView.piles.find((p) => p.zone === "hand" && p.seat === "ann")!;
    const annHandForBen = benView.piles.find((p) => p.zone === "hand" && p.seat === "ann")!;
    expect(annHand.cards).toHaveLength(2);
    expect(annHandForBen.cards).toBeUndefined();
    expect(annHandForBen.count).toBe(2);
    const poolForAnn = annView.piles.find((p) => p.zone === "pool")!;
    expect(poolForAnn.cards).toBeUndefined();
    expect(poolForAnn.count).toBe(10);

    expect(annView.provisional).toBe(true);
    expect(annView.pending && annView.pending.own).toBe(true);
    expect(benView.pending).toEqual({ own: false, seat: "ann", prompt: "toy.play", index: 0 });
  });

  test("event redaction hides privately moved cards from other seats", () => {
    const { ruleset, match } = fresh();
    const step = submit(ruleset, match, { type: "deal", seat: "ann" });
    if (step.outcome.status !== "pending") throw new Error("expected pending");
    const moves = step.outcome.events.filter((e) => e.type === "move");
    expect(moves).toHaveLength(2);
    for (const move of moves) {
      expect((redactEvent(move, "ann") as { card: string | null }).card).not.toBeNull();
      expect((redactEvent(move, "ben") as { card: string | null }).card).toBeNull();
      expect((redactEvent(move, null) as { card: string | null }).card).toBeNull();
    }
  });

  test("op events are kept for the re-run check but omitted by redaction for every viewer", () => {
    const { ruleset, match } = fresh();
    const step = submit(ruleset, match, { type: "deal", seat: "ann" });
    if (step.outcome.status !== "pending") throw new Error("expected pending");
    const op = step.outcome.events.find((e) => e.type === "op")!;
    expect("args" in op).toBe(true);
    for (const viewer of ["ann", "ben", null]) expect(redactEvent(op, viewer)).toBeNull();
  });

  test("returned events share no object with the committed state and cannot be mutated", () => {
    const { ruleset, match } = fresh();
    let step = submit(ruleset, match, { type: "deal", seat: "ann" });
    step = answer(ruleset, step.match, "ann", [step.match.open!.pending.options[0]!.id]);
    step = answer(ruleset, step.match, "ben", ["up"]);
    if (step.outcome.status !== "committed") throw new Error("expected committed");
    const committed = step.match.committed;
    const before = hashData(committed);

    const stateObjects = new Set<unknown>();
    const collect = (value: unknown): void => {
      if (value !== null && typeof value === "object") {
        stateObjects.add(value);
        for (const child of Object.values(value)) collect(child);
      }
    };
    collect(committed);
    const shared: string[] = [];
    const check = (value: unknown, path: string): void => {
      if (value !== null && typeof value === "object") {
        if (stateObjects.has(value)) shared.push(path);
        expect(Object.isFrozen(value)).toBe(true);
        for (const [key, child] of Object.entries(value)) check(child, `${path}.${key}`);
      }
    };
    step.outcome.events.forEach((event, i) => check(event, `events[${i}]`));
    expect(shared).toEqual([]);

    const move = step.outcome.events.find((e) => e.type === "move") as { to: { zone: string } };
    expect(() => {
      move.to.zone = "vault";
    }).toThrow(TypeError);
    expect(hashData(committed)).toBe(before);
  });

  test("a pending outcome and the open record are immutable, so a caller cannot weaken the re-run check", () => {
    const { ruleset, match } = fresh();
    const step = submit(ruleset, match, { type: "deal", seat: "ann" });
    const outcome = step.outcome;
    if (outcome.status !== "pending") throw new Error("expected pending");
    const open = step.match.open!;
    for (const [name, value] of Object.entries({
      outcome,
      preview: open.preview,
      choices: open.choices,
      pending: open.pending,
      answers: open.answers,
      action: open.action,
      previewState: open.previewState,
    })) {
      expect({ name, mutable: mutablePaths(value) }).toEqual({ name, mutable: [] });
    }
    // Truncating the preview would silently drop the re-run prefix check.
    expect(() => {
      // @ts-expect-error typed read-only as well as frozen
      outcome.events.length = 0;
    }).toThrow(TypeError);
    // Editing the pending choice would change what the re-run is compared with.
    expect(() => {
      (outcome.pending.options[0] as { enabled: boolean }).enabled = false;
    }).toThrow(TypeError);

    const next = answer(ruleset, step.match, "ann", [open.pending.options[0]!.id]);
    expect(next.outcome.status).toBe("pending");
    expect(mutablePaths(next.match.open)).toEqual([]);
    const done = answer(ruleset, next.match, "ben", ["up"]);
    if (done.outcome.status !== "committed") throw new Error("expected committed");
    expect(mutablePaths(done.outcome)).toEqual([]);
  });

  test("owner-only store values are visible to their owner only; undeclared visibility shows nothing", () => {
    const { ruleset, match } = fresh();
    let m = submit(ruleset, match, { type: "deal", seat: "ann" }).match;
    m = answer(ruleset, m, "ann", [m.open!.pending.options[0]!.id]).match;
    m = answer(ruleset, m, "ben", []).match;
    expect(matchView(ruleset, m, "ann").store.secret).toEqual({ ann: expect.any(String) });
    expect(matchView(ruleset, m, "ben").store.secret).toEqual({ ben: null });
    expect(matchView(ruleset, m, null).store.secret).toBeUndefined();
    expect(matchView(ruleset, m, "ann").piles.some((p) => p.zone === "vault")).toBe(false);
  });
});
