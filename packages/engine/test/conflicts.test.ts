/**
 * §A4 conflicts, resolved once at match creation from manifests and config:
 * exclusive rule slots (RULE_CONFLICT unless config names a winner), additive
 * hook order (config list, else the plugins array), and load errors.
 */
import { describe, expect, test } from "bun:test";
import {
  KernelError,
  loadRuleset,
  toErrorInfo,
  type CardRecord,
  type HookDecl,
  type Json,
  type NativePluginBundle,
  type OverrideDecl,
  type PluginBundle,
  type RulesetLayers,
  type SlotDecl,
} from "../src/index.ts";

interface FakeSpec {
  requires?: string[];
  slots?: SlotDecl[];
  overrides?: OverrideDecl[];
  hooks?: HookDecl[];
  cards?: CardRecord[];
  engineApi?: string;
}

/** A plugin with only the declarations a conflict test needs; every named handler exists. */
function fake(id: string, spec: FakeSpec = {}): NativePluginBundle {
  const names = [
    ...(spec.slots ?? []).flatMap((s) => (s.handler ? [s.handler] : [])),
    ...(spec.overrides ?? []).map((o) => o.handler),
    ...(spec.hooks ?? []).map((h) => h.handler),
  ];
  return {
    manifest: {
      id,
      version: "0.1.0",
      engineApi: spec.engineApi ?? "^0.1",
      ...(spec.requires ? { requires: spec.requires } : {}),
      ...(spec.slots ? { slots: spec.slots } : {}),
      ...(spec.overrides ? { overrides: spec.overrides } : {}),
      ...(spec.hooks ? { hooks: spec.hooks } : {}),
    },
    handlers: Object.fromEntries(names.map((name) => [name, () => null])),
    ...(spec.cards ? { cards: spec.cards } : {}),
  };
}

/** The host: defines two slots, one with an explicit handler. */
const host = (): NativePluginBundle =>
  fake("host", { slots: [{ id: "draw.pick" }, { id: "score.cost", handler: "cost" }] });
const overriding = (id: string, slot = "draw.pick"): NativePluginBundle =>
  fake(id, { requires: ["host"], overrides: [{ slot, handler: `${id}Pick` }] });
const hooking = (id: string, points: Array<[string, string]>): NativePluginBundle =>
  fake(id, { hooks: points.map(([name, point]) => ({ id: `${id}.${name}`, point, handler: `h_${name}` })) });

function thrown(fn: () => unknown): KernelError {
  try {
    fn();
  } catch (err) {
    if (err instanceof KernelError) return err;
    throw err;
  }
  throw new Error("expected a KernelError");
}

function errorOf(fn: () => unknown): { code: string; params: unknown } {
  const err = thrown(fn);
  expect(toErrorInfo(err).redacted).toBeUndefined(); // key-only params: nothing to redact
  return { code: err.code, params: err.params };
}

describe("rule slots: exclusive, one implementation", () => {
  test("with no override the definer's own implementation wins", () => {
    const ruleset = loadRuleset([host()]);
    expect(ruleset.slots.get("draw.pick")).toEqual({
      definer: "host",
      winner: { plugin: "host", handler: null },
      contenders: [],
    });
    expect(ruleset.slots.get("score.cost")!.winner).toEqual({ plugin: "host", handler: "cost" });
  });

  test("a single override wins without config", () => {
    const ruleset = loadRuleset([host(), overriding("alpha")]);
    expect(ruleset.slots.get("draw.pick")).toEqual({
      definer: "host",
      winner: { plugin: "alpha", handler: "alphaPick" },
      contenders: ["alpha"],
    });
    expect(ruleset.slots.get("score.cost")!.winner.plugin).toBe("host");
  });

  test("two overrides of one slot fail with RULE_CONFLICT naming the slot and every contender", () => {
    expect(errorOf(() => loadRuleset([host(), overriding("alpha"), overriding("beta"), overriding("gamma")]))).toEqual({
      code: "RULE_CONFLICT",
      params: { slot: "draw.pick", contenders: ["alpha", "beta", "gamma"] },
    });
  });

  test("config names the winner among the contenders, or keeps the definer's implementation", () => {
    const bundles = [host(), overriding("alpha"), overriding("beta")];
    const pick = (layers: RulesetLayers) => loadRuleset(bundles, layers).slots.get("draw.pick")!.winner;
    expect(pick({ preset: { conflicts: { rules: { "draw.pick": "beta" } } } })).toEqual({
      plugin: "beta",
      handler: "betaPick",
    });
    expect(pick({ match: { conflicts: { rules: { "draw.pick": "host" } } } })).toEqual({
      plugin: "host",
      handler: null,
    });
    // The match layer wins over the preset, slot by slot.
    expect(
      pick({
        preset: { conflicts: { rules: { "draw.pick": "beta" } } },
        match: { conflicts: { rules: { "draw.pick": "alpha" } } },
      }),
    ).toEqual({ plugin: "alpha", handler: "alphaPick" });
  });

  test("config can keep the definer against a single override", () => {
    const ruleset = loadRuleset([host(), overriding("alpha")], {
      match: { conflicts: { rules: { "draw.pick": "host" } } },
    });
    expect(ruleset.slots.get("draw.pick")!.winner).toEqual({ plugin: "host", handler: null });
  });

  test("the ruleset hash follows the winner, not the wording of the config", () => {
    const bundles = [host(), overriding("alpha"), overriding("beta")];
    const hashFor = (winner: string) =>
      loadRuleset(bundles, { match: { conflicts: { rules: { "draw.pick": winner } } } }).hash;
    expect(hashFor("alpha")).not.toBe(hashFor("beta"));
    expect(hashFor("alpha")).not.toBe(hashFor("host"));

    const single = [host(), overriding("alpha")];
    expect(loadRuleset(single).hash).toBe(
      loadRuleset(single, { preset: { conflicts: { rules: { "draw.pick": "alpha" } } } }).hash,
    );
  });

  test("resolutions are deep-frozen", () => {
    const resolution = loadRuleset([host(), overriding("alpha")]).slots.get("draw.pick")!;
    expect(Object.isFrozen(resolution) && Object.isFrozen(resolution.winner) && Object.isFrozen(resolution.contenders)).toBe(
      true,
    );
  });
});

describe("additive hooks: deterministic order", () => {
  const bundles = () => [
    hooking("one", [
      ["a", "meld"],
      ["b", "meld"],
      ["t", "turn"],
    ]),
    hooking("two", [["a", "meld"]]),
    hooking("three", [["a", "meld"]]),
  ];
  const order = (ruleset: ReturnType<typeof loadRuleset>, point: string) =>
    ruleset.hooks.get(point)!.map((h) => h.id);

  test("without config, hooks run in plugins-array order, then manifest order", () => {
    const ruleset = loadRuleset(bundles());
    expect(order(ruleset, "meld")).toEqual(["one.a", "one.b", "two.a", "three.a"]);
    expect(order(ruleset, "turn")).toEqual(["one.t"]);
    expect(ruleset.hooks.get("meld")![2]).toEqual({ id: "two.a", plugin: "two", handler: "h_a" });
    const reversed = loadRuleset([...bundles()].reverse());
    expect(order(reversed, "meld")).toEqual(["three.a", "two.a", "one.a", "one.b"]);
  });

  test("a config order list runs first, in list order; unlisted hooks follow in plugins-array order", () => {
    const ruleset = loadRuleset(bundles(), { preset: { conflicts: { order: { meld: ["three.a", "one.b"] } } } });
    expect(order(ruleset, "meld")).toEqual(["three.a", "one.b", "one.a", "two.a"]);
    expect(order(ruleset, "turn")).toEqual(["one.t"]);
  });

  test("the match layer's list replaces the preset's for that point", () => {
    const ruleset = loadRuleset(bundles(), {
      preset: { conflicts: { order: { meld: ["three.a", "one.b"] } } },
      match: { conflicts: { order: { meld: ["two.a"] } } },
    });
    expect(order(ruleset, "meld")).toEqual(["two.a", "one.a", "one.b", "three.a"]);
  });

  test("the hash follows the resolved order", () => {
    const plain = loadRuleset(bundles()).hash;
    expect(loadRuleset(bundles(), { match: { conflicts: { order: { meld: ["two.a"] } } } }).hash).not.toBe(plain);
    // Listing the default order changes nothing.
    expect(loadRuleset(bundles(), { match: { conflicts: { order: { meld: ["one.a", "one.b"] } } } }).hash).toBe(plain);
  });
});

describe("load errors", () => {
  test.each<[string, () => PluginBundle[], Record<string, Json>]>([
    ["missing requires", () => [overriding("alpha")], { reason: "missing_requirement", plugin: "alpha", requires: "host" }],
    [
      "engineApi mismatch",
      () => [fake("old", { engineApi: "^0.2" })],
      { reason: "engine_api_mismatch", plugin: "old", wantedMajor: 0, wantedMinor: 2, kernel: "0.1.0" },
    ],
    [
      "duplicate card id across plugins",
      () => [fake("p1", { cards: [{ id: "k1" }] }), fake("p2", { cards: [{ id: "k1" }] })],
      { reason: "duplicate_card", card: "k1" },
    ],
    [
      "two definers of one slot",
      () => [host(), fake("rival", { slots: [{ id: "draw.pick" }] })],
      { reason: "duplicate_slot", plugin: "rival", slot: "draw.pick", holder: "host" },
    ],
    [
      "override of a slot nobody defines",
      () => [host(), overriding("alpha", "draw.other")],
      { reason: "unknown_slot", plugin: "alpha", slot: "draw.other" },
    ],
    [
      "override of the plugin's own slot",
      () => [fake("self", { slots: [{ id: "s.x" }], overrides: [{ slot: "s.x", handler: "h" }] })],
      { reason: "override_own_slot", plugin: "self", slot: "s.x" },
    ],
    [
      "one plugin overriding a slot twice",
      () => [
        host(),
        fake("twice", {
          overrides: [
            { slot: "draw.pick", handler: "h1" },
            { slot: "draw.pick", handler: "h2" },
          ],
        }),
      ],
      { reason: "duplicate_override", plugin: "twice", slot: "draw.pick" },
    ],
    [
      "override handler missing",
      () => [host(), { ...overriding("alpha"), handlers: {} }],
      { reason: "missing_handler", plugin: "alpha", handler: "alphaPick", where: "override:draw.pick" },
    ],
    [
      "slot handler missing",
      () => [{ ...host(), handlers: {} }],
      { reason: "missing_handler", plugin: "host", handler: "cost", where: "slot:score.cost" },
    ],
    [
      "hook handler missing",
      () => [{ ...hooking("one", [["a", "meld"]]), handlers: {} }],
      { reason: "missing_handler", plugin: "one", handler: "h_a", where: "hook:one.a" },
    ],
    [
      "hook id without its plugin prefix",
      () => [fake("one", { hooks: [{ id: "other.a", point: "meld", handler: "h" }] })],
      { reason: "hook_id_prefix", plugin: "one", hook: "other.a" },
    ],
    [
      "hook id that is only the prefix",
      () => [fake("one", { hooks: [{ id: "one.", point: "meld", handler: "h" }] })],
      { reason: "hook_id_prefix", plugin: "one", hook: "one." },
    ],
    [
      "duplicate hook id",
      () => [
        fake("one", {
          hooks: [
            { id: "one.a", point: "meld", handler: "h" },
            { id: "one.a", point: "turn", handler: "h" },
          ],
        }),
      ],
      { reason: "duplicate_hook", plugin: "one", hook: "one.a" },
    ],
    [
      "invalid hook point",
      () => [fake("one", { hooks: [{ id: "one.a", point: "has space", handler: "h" }] })],
      { reason: "invalid_hook_point", plugin: "one", hook: "one.a" },
    ],
    ["invalid slot id", () => [fake("p", { slots: [{ id: "9lives" }] })], { reason: "invalid_slot_id", plugin: "p" }],
    ["plugin id containing a dot", () => [fake("fan.x")], { reason: "invalid_plugin_id" }],
    [
      "invalid override slot",
      () => [fake("p", { overrides: [{ slot: "", handler: "h" }] })],
      { reason: "invalid_override_slot", plugin: "p" },
    ],
    ["invalid hook id", () => [fake("p", { hooks: [{ id: "", point: "x", handler: "h" }] })], { reason: "invalid_hook_id", plugin: "p" }],
    [
      "slots field that is not a list",
      () => [{ ...fake("p"), manifest: { ...fake("p").manifest, slots: "draw.pick" as never } }],
      { reason: "invalid_manifest", plugin: "p", field: "slots" },
    ],
    [
      "a manifest field the kernel does not read",
      () => [{ ...fake("p"), manifest: { ...fake("p").manifest, intercepts: [] } as never }],
      { reason: "invalid_manifest", plugin: "p", field: "intercepts" },
    ],
    [
      "a misspelt manifest field",
      () => [{ ...fake("p"), manifest: { ...fake("p").manifest, hook: [] } as never }],
      { reason: "invalid_manifest", plugin: "p", field: "hook" },
    ],
    [
      "hooks entry that is not an object",
      () => [{ ...fake("p"), manifest: { ...fake("p").manifest, hooks: ["p.a"] as never } }],
      { reason: "invalid_manifest", plugin: "p", field: "hooks" },
    ],
  ])("%s is PLUGIN_LOAD", (_name, bundles, params) => {
    expect(errorOf(() => loadRuleset(bundles()))).toEqual({ code: "PLUGIN_LOAD", params });
  });

  const withHooks = () => [host(), overriding("alpha"), hooking("one", [["a", "meld"]]), hooking("two", [["t", "turn"]])];

  test.each<[string, RulesetLayers, Record<string, Json>]>([
    [
      "an unknown plugin as slot winner",
      { match: { conflicts: { rules: { "draw.pick": "ghost" } } } },
      { layer: "match", path: "conflicts.rules.draw.pick", reason: "unknown_plugin", plugin: "ghost" },
    ],
    [
      "an unknown slot",
      { match: { conflicts: { rules: { "draw.nope": "alpha" } } } },
      { layer: "match", path: "conflicts.rules.draw.nope", reason: "unknown_slot", slot: "draw.nope" },
    ],
    [
      "a winner that does not contend for the slot",
      { match: { conflicts: { rules: { "draw.pick": "one" } } } },
      { layer: "match", path: "conflicts.rules.draw.pick", reason: "not_a_contender", plugin: "one", slot: "draw.pick" },
    ],
    [
      "an order entry of an unknown plugin",
      { match: { conflicts: { order: { meld: ["one.a", "ghost.a"] } } } },
      { layer: "match", path: "conflicts.order.meld.1", reason: "unknown_plugin", hook: "ghost.a" },
    ],
    [
      "an order entry naming no hook of a known plugin",
      { match: { conflicts: { order: { meld: ["one.zz"] } } } },
      { layer: "match", path: "conflicts.order.meld.0", reason: "unknown_hook", hook: "one.zz" },
    ],
    [
      "an order entry on the wrong point",
      { match: { conflicts: { order: { meld: ["two.t"] } } } },
      { layer: "match", path: "conflicts.order.meld.0", reason: "wrong_point", hook: "two.t", point: "meld" },
    ],
    [
      "an order list for a point no hook uses",
      { match: { conflicts: { order: { mled: [] } } } },
      { layer: "match", path: "conflicts.order.mled", reason: "unknown_point", point: "mled" },
    ],
  ])("%s in config conflicts is INVALID_CONFIG naming the layer", (_name, layers, params) => {
    expect(errorOf(() => loadRuleset(withHooks(), layers))).toEqual({ code: "INVALID_CONFIG", params });
  });

  test("a config error is reported even when it would also resolve a conflict", () => {
    // The preset names a valid winner; the match layer then names a ghost: the match layer is at fault.
    const err = thrown(() =>
      loadRuleset([host(), overriding("alpha"), overriding("beta")], {
        preset: { conflicts: { rules: { "draw.pick": "alpha" } } },
        match: { conflicts: { rules: { "draw.pick": "ghost" } } },
      }),
    );
    expect(err.params).toMatchObject({ layer: "match", reason: "unknown_plugin" });
  });

  test("a bad reference in the preset is refused even when the match layer replaces it", () => {
    const rules = thrown(() =>
      loadRuleset([host(), overriding("alpha"), overriding("beta"), hooking("one", [["a", "meld"]])], {
        preset: { conflicts: { rules: { "draw.pick": "one" } } },
        match: { conflicts: { rules: { "draw.pick": "alpha" } } },
      }),
    );
    expect(rules.params).toEqual({
      layer: "preset",
      path: "conflicts.rules.draw.pick",
      reason: "not_a_contender",
      plugin: "one",
      slot: "draw.pick",
    });
    const order = thrown(() =>
      loadRuleset(withHooks(), {
        preset: { conflicts: { order: { meld: ["one.zz"] } } },
        match: { conflicts: { order: { meld: ["one.a"] } } },
      }),
    );
    expect(order.params).toEqual({
      layer: "preset",
      path: "conflicts.order.meld.0",
      reason: "unknown_hook",
      hook: "one.zz",
    });
  });
});

describe("a shared preset: entries for plugins this match lacks are skipped, the rest stays strict", () => {
  /** One preset written for a large plugin set; "ghost" is never loaded. */
  const SHARED: RulesetLayers["preset"] = {
    config: { ghost: { anything: true } },
    conflicts: {
      rules: { "draw.pick": "alpha", "ghost.slot": "ghost" },
      order: { meld: ["ghost.a", "two.a", "one.b", "gamma.x"], ghostPoint: ["ghost.z"] },
    },
  };
  const order = (ruleset: ReturnType<typeof loadRuleset>, point: string) =>
    ruleset.hooks.get(point)?.map((h) => h.id);

  test("it loads for two different plugin sets, each keeping only its own entries", () => {
    const wide = loadRuleset(
      [host(), overriding("alpha"), overriding("beta"), hooking("one", [["a", "meld"], ["b", "meld"]]), hooking("two", [["a", "meld"]])],
      { preset: SHARED },
    );
    expect(wide.slots.get("draw.pick")!.winner.plugin).toBe("alpha");
    expect(order(wide, "meld")).toEqual(["two.a", "one.b", "one.a"]);

    // No alpha (the preset's winner) and no "two": beta wins as the only override; one.b still goes first.
    const narrow = loadRuleset([host(), overriding("beta"), hooking("one", [["a", "meld"], ["b", "meld"]])], {
      preset: SHARED,
    });
    expect(narrow.slots.get("draw.pick")!.winner.plugin).toBe("beta");
    expect(order(narrow, "meld")).toEqual(["one.b", "one.a"]);
    expect(narrow.plugins.has("ghost")).toBe(false);
  });

  test("skipped entries do not change the hash", () => {
    const bundles = () => [host(), overriding("beta"), hooking("one", [["a", "meld"], ["b", "meld"]])];
    const trimmed: RulesetLayers["preset"] = { conflicts: { order: { meld: ["one.b"] } } };
    expect(loadRuleset(bundles(), { preset: SHARED }).hash).toBe(loadRuleset(bundles(), { preset: trimmed }).hash);
  });

  test("a typo for a loaded plugin still fails in the preset", () => {
    const bundles = () => [host(), overriding("alpha"), hooking("one", [["a", "meld"]]), hooking("two", [["t", "turn"]])];
    const cases: Array<[RulesetLayers["preset"], Record<string, Json>]> = [
      [
        { conflicts: { order: { meld: ["ghost.a", "one.zz"] } } },
        { layer: "preset", path: "conflicts.order.meld.1", reason: "unknown_hook", hook: "one.zz" },
      ],
      [
        { conflicts: { order: { meld: ["two.t"] } } },
        { layer: "preset", path: "conflicts.order.meld.0", reason: "wrong_point", hook: "two.t", point: "meld" },
      ],
      [
        { conflicts: { order: { mled: ["ghost.a", "one.a"] } } },
        { layer: "preset", path: "conflicts.order.mled", reason: "unknown_point", point: "mled" },
      ],
      [
        { conflicts: { rules: { "draw.pick": "two" } } },
        { layer: "preset", path: "conflicts.rules.draw.pick", reason: "not_a_contender", plugin: "two", slot: "draw.pick" },
      ],
      [
        { conflicts: { rules: { "draw.pik": "alpha" } } },
        { layer: "preset", path: "conflicts.rules.draw.pik", reason: "unknown_slot", slot: "draw.pik" },
      ],
      [
        { conflicts: { order: { mled: [] } } },
        { layer: "preset", path: "conflicts.order.mled", reason: "unknown_point", point: "mled" },
      ],
      [
        { conflicts: { order: { meld: ["one.sub.hook"] } } },
        { layer: "preset", path: "conflicts.order.meld.0", reason: "unknown_hook", hook: "one.sub.hook" },
      ],
    ];
    for (const [preset, params] of cases) {
      expect(errorOf(() => loadRuleset(bundles(), { preset }))).toEqual({ code: "INVALID_CONFIG", params });
    }
    // An empty order list on a declared point is allowed in a preset and preserves default order.
    const emptyDeclared = loadRuleset(bundles(), { preset: { conflicts: { order: { meld: [] } } } });
    expect(order(emptyDeclared, "meld")).toEqual(["one.a"]);
  });

  test("the match layer stays strict about absent plugins", () => {
    const bundles = () => [host(), overriding("alpha"), hooking("one", [["a", "meld"]])];
    expect(errorOf(() => loadRuleset(bundles(), { match: { conflicts: { rules: { "draw.pick": "ghost" } } } })).params).toMatchObject({
      layer: "match",
      reason: "unknown_plugin",
    });
    expect(errorOf(() => loadRuleset(bundles(), { match: { conflicts: { order: { meld: ["ghost.a"] } } } })).params).toMatchObject({
      layer: "match",
      reason: "unknown_plugin",
    });
  });
});
