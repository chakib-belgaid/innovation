/**
 * §A7 layered config: plugin defaults ← preset ← match overrides, each layer
 * checked against the plugin's schema (a JSON-Schema subset) at match creation.
 */
import { describe, expect, test } from "bun:test";
import {
  compileSchema,
  isSchemaProblem,
  KernelError,
  loadRuleset,
  mergeConfig,
  startMatch,
  submit,
  toErrorInfo,
  validateConfig,
  type Ctx,
  type Json,
  type PluginBundle,
  type RulesetLayers,
  type SchemaNode,
} from "../src/index.ts";
import { toyPlugin } from "./toy-plugin.ts";

function schema(raw: Json): SchemaNode {
  const compiled = compileSchema(raw);
  if (isSchemaProblem(compiled)) throw new Error(`schema problem ${JSON.stringify(compiled)}`);
  return compiled;
}

/** The error a call throws, or a failure if it does not throw. */
function thrown(fn: () => unknown): KernelError {
  try {
    fn();
  } catch (err) {
    if (err instanceof KernelError) return err;
    throw err;
  }
  throw new Error("expected a KernelError");
}

/** A plugin with a nested config, to exercise merging and the validator through the loader. */
function nestedPlugin(): PluginBundle {
  return {
    manifest: {
      id: "nest",
      version: "0.1.0",
      engineApi: "^0.1",
      actions: [{ id: "peek", handler: "peek", validate: "allow" }],
    },
    handlers: {
      allow: () => null,
      peek(ctx: Ctx) {
        ctx.reject("PEEK", { size: (ctx.config<{ board: { size: number } }>()).board.size });
      },
    },
    config: { board: { size: 3, shape: "square" }, tags: ["a", "b"], limits: { "2": 6, "3": 5 } },
    configSchema: {
      type: "object",
      additionalProperties: false,
      required: ["board", "tags", "limits"],
      properties: {
        board: {
          type: "object",
          additionalProperties: false,
          required: ["size", "shape"],
          properties: {
            size: { type: "integer", minimum: 1, maximum: 9 },
            shape: { enum: ["square", "hex"] },
          },
        },
        tags: { type: "array", items: { type: "string" }, uniqueItems: true },
        limits: {
          type: "object",
          additionalProperties: false,
          patternProperties: { "^[2-5]$": { type: "integer", minimum: 1 } },
        },
      },
    },
  };
}

describe("schema subset validator", () => {
  const node = schema({
    type: "object",
    additionalProperties: false,
    required: ["n", "mode"],
    properties: {
      n: { type: "integer", minimum: 1, maximum: 5 },
      x: { type: "number" },
      mode: { enum: ["a", "b"] },
      maybe: { type: ["integer", "null"] },
      flag: { type: "boolean" },
      list: { type: "array", items: { type: "integer" }, uniqueItems: true },
      inner: {
        type: "object",
        required: ["k"],
        properties: { k: { type: "string" } },
        additionalProperties: { type: "integer" },
      },
      byKey: { type: "object", additionalProperties: false, patternProperties: { "^[a-c]$": { type: "integer" } } },
    },
  });
  const ok: Record<string, Json> = { n: 3, mode: "a" };

  test("accepts values that satisfy every keyword", () => {
    expect(validateConfig(node, ok)).toBeNull();
    expect(
      validateConfig(node, {
        ...ok,
        x: 1.5,
        maybe: null,
        flag: false,
        list: [1, 2],
        inner: { k: "v", extra: 2 },
        byKey: { a: 1, c: 2 },
      }),
    ).toBeNull();
    expect(validateConfig(node, { ...ok, x: 2, maybe: 4 })).toBeNull(); // an integer is a number
  });

  test.each([
    ["type", { ...ok, n: "3" }, "n"],
    ["type", { ...ok, n: 2.5 }, "n"], // not an integer
    ["type", { ...ok, flag: 1 }, "flag"],
    ["type", { ...ok, maybe: "x" }, "maybe"],
    ["type", "not an object", "."],
    ["enum", { ...ok, mode: "c" }, "mode"],
    ["minimum", { ...ok, n: 0 }, "n"],
    ["maximum", { ...ok, n: 6 }, "n"],
    ["required", { n: 1 }, "mode"],
    ["unknown_key", { ...ok, extra: 1 }, "extra"],
    ["required", { ...ok, inner: {} }, "inner.k"],
    ["type", { ...ok, inner: { k: "v", extra: "s" } }, "inner.extra"],
    ["type", { ...ok, list: [1, "2"] }, "list.1"],
    ["duplicate_item", { ...ok, list: [1, 2, 1] }, "list.2"],
    ["type", { ...ok, byKey: { a: "1" } }, "byKey.a"],
    ["unknown_key", { ...ok, byKey: { d: 1 } }, "byKey.d"],
    ["invalid_key", { ...ok, "bad key": 1 }, "."],
  ] as Array<[string, Json, string]>)("rejects with %s at the dotted path of the value", (reason, value, path) => {
    expect(validateConfig(node, value)).toEqual({ path, reason });
  });

  test.each([
    [{ type: "object", oneOf: [] }, { path: ".", problem: "unsupported_keyword", keyword: "oneOf" }],
    [{ properties: { a: { pattern: "^x" } } }, { path: "a", problem: "unsupported_keyword", keyword: "pattern" }],
    [{ type: "text" }, { path: ".", problem: "invalid_value", keyword: "type" }],
    [{ type: [] }, { path: ".", problem: "invalid_value", keyword: "type" }],
    [{ enum: [] }, { path: ".", problem: "invalid_value", keyword: "enum" }],
    [{ minimum: "1" }, { path: ".", problem: "invalid_value", keyword: "minimum" }],
    [{ required: "a" }, { path: ".", problem: "invalid_value", keyword: "required" }],
    [{ items: [] }, { path: ".", problem: "invalid_value", keyword: "items" }],
    [{ uniqueItems: 1 }, { path: ".", problem: "invalid_value", keyword: "uniqueItems" }],
    [{ patternProperties: { "(": {} } }, { path: ".", problem: "invalid_pattern", keyword: "patternProperties" }],
    [{ items: { type: "nope" } }, { path: "items", problem: "invalid_value", keyword: "type" }],
    ["object", { path: ".", problem: "not_an_object" }],
  ] as Array<[Json, unknown]>)("refuses a schema outside the subset: %j", (raw, problem) => {
    expect(compileSchema(raw)).toEqual(problem as never);
  });

  test("a key matching both a property and a pattern must satisfy both", () => {
    const both = schema({
      type: "object",
      properties: { a: { type: "integer" } },
      patternProperties: { "^a$": { minimum: 5 } },
    });
    expect(validateConfig(both, { a: 6 })).toBeNull();
    expect(validateConfig(both, { a: 3 })).toEqual({ path: "a", reason: "minimum" });
    expect(validateConfig(both, { a: 6.5 })).toEqual({ path: "a", reason: "type" });
  });

  test("annotations are allowed and change nothing", () => {
    const annotated = schema({ $comment: "c", title: "t", description: "d", default: 1, type: "integer" });
    expect(validateConfig(annotated, 1)).toBeNull();
    expect(validateConfig(annotated, "1")).toEqual({ path: ".", reason: "type" });
  });

  test("merging: objects merge key by key, arrays and scalars replace, inputs are untouched", () => {
    const base = { a: { x: 1, y: [1, 2] }, b: 2 };
    const patch = { a: { y: [3] }, c: null };
    expect(mergeConfig(base, patch)).toEqual({ a: { x: 1, y: [3] }, b: 2, c: null });
    expect(base).toEqual({ a: { x: 1, y: [1, 2] }, b: 2 });
    expect(patch).toEqual({ a: { y: [3] }, c: null });
  });

  test("patternProperties ReDoS guard: accepts linear patterns (including char-class literals) and rejects non-linear ones", () => {
    const allowed = [
      "^[2-5]$",
      "^[a-z0-9_-]{1,16}$",
      "^(?:red|blue|green)$",
      "^[+*?()]+$",
      "^\\+[0-9]{2}$",
      "^(?<age>[0-9]{1,2})$",
      "^[a-z]{2}-[0-9]{2}$",
    ];
    for (const pat of allowed) {
      const compiled = compileSchema({ type: "object", patternProperties: { [pat]: { type: "integer" } } });
      expect("problem" in compiled).toBe(false);
    }

    const rejected = [
      "(a+)+$", // quantified group with nested quantifier
      "(a|a)+$", // quantified alternation group
      "(?:ab)+$", // any quantified group
      "(ab){1,3}$", // brace-quantified group
      "a++$", // stacked quantifier
      "a*?$", // lazy/stacked quantifier
      "^(a)\\1$", // numeric backreference
      "^(?<g>a)\\k<g>$", // named backreference
      "^(?=a)a$", // positive lookahead
      "^(?!b)a$", // negative lookahead
      "^(?<=a)b$", // positive lookbehind
      "^(?<!b)a$", // negative lookbehind
      "a{1,65}$", // brace count > 64
      "^a*a*a*a*b$", // > 3 variable-length quantifiers (polynomial blowup)
      `^${"a".repeat(128)}$`, // length > 128
    ];
    for (const pat of rejected) {
      expect(compileSchema({ type: "object", patternProperties: { [pat]: { type: "integer" } } })).toEqual({
        path: ".",
        problem: "invalid_pattern",
        keyword: "patternProperties",
      });
    }
  });
});

describe("layered config through loadRuleset", () => {
  /** Deal size seen by the toy plugin: the number of options of its first choice. */
  function dealSize(layers: RulesetLayers): number {
    const ruleset = loadRuleset([toyPlugin()], layers);
    const { match } = startMatch(ruleset, { matchId: "m", seats: ["ann", "ben"], seed: 1 });
    const step = submit(ruleset, match, { type: "deal", seat: "ann" });
    if (step.outcome.status !== "pending") throw new Error("expected pending");
    return step.outcome.pending.options.length;
  }

  test("defaults ← preset ← match: the later layer wins, and handlers see the merged value", () => {
    expect(dealSize({})).toBe(2);
    expect(dealSize({ preset: { config: { toy: { dealSize: 3 } } } })).toBe(3);
    expect(dealSize({ match: { config: { toy: { dealSize: 4 } } } })).toBe(4);
    expect(dealSize({ preset: { config: { toy: { dealSize: 3 } } }, match: { config: { toy: { dealSize: 4 } } } })).toBe(4);
    expect(dealSize({ preset: { config: { toy: { dealSize: 3 } } }, match: {} })).toBe(3);
  });

  test("nested objects merge, arrays replace, records keyed by pattern take new keys", () => {
    const ruleset = loadRuleset([nestedPlugin()], {
      preset: { config: { nest: { board: { size: 5 }, tags: ["z"] } } },
      match: { config: { nest: { limits: { "4": 4 } } } },
    });
    expect(ruleset.plugins.get("nest")!.config).toEqual({
      board: { size: 5, shape: "square" },
      tags: ["z"],
      limits: { "2": 6, "3": 5, "4": 4 },
    });
  });

  test("the merged config is deep-frozen; the caller's layers are neither frozen nor changed", () => {
    const layers: RulesetLayers = { match: { config: { nest: { board: { size: 7 } } } } };
    const before = structuredClone(layers);
    const ruleset = loadRuleset([nestedPlugin()], layers);
    const config = ruleset.plugins.get("nest")!.config as { board: { size: number } };
    expect(Object.isFrozen(config) && Object.isFrozen(config.board)).toBe(true);
    expect(() => {
      config.board.size = 1;
    }).toThrow(TypeError);
    expect(layers).toEqual(before);
    expect(Object.isFrozen(layers.match!.config!.nest)).toBe(false);
  });

  test("the ruleset hash changes with the merged config, not with how the layers were split", () => {
    const base = loadRuleset([toyPlugin()]).hash;
    const three = loadRuleset([toyPlugin()], { match: { config: { toy: { dealSize: 3 } } } }).hash;
    const threeViaPreset = loadRuleset([toyPlugin()], { preset: { config: { toy: { dealSize: 3 } } } }).hash;
    const backToTwo = loadRuleset([toyPlugin()], {
      preset: { config: { toy: { dealSize: 3 } } },
      match: { config: { toy: { dealSize: 2 } } },
    }).hash;
    expect(three).not.toBe(base);
    expect(threeViaPreset).toBe(three);
    expect(backToTwo).toBe(base);
  });

  test.each([
    ["match", { match: { config: { toy: { dealSize: "3" } } } }, { plugin: "toy", path: "dealSize", reason: "type" }],
    ["match", { match: { config: { toy: { dealSize: 9 } } } }, { plugin: "toy", path: "dealSize", reason: "maximum" }],
    ["preset", { preset: { config: { toy: { dealsize: 3 } } } }, { plugin: "toy", path: "dealsize", reason: "unknown_key" }],
    ["preset", { preset: { config: { toy: [] } } }, { plugin: "toy", path: ".", reason: "type" }],
    ["match", { match: { config: { nope: {} } } }, { plugin: "nope", path: ".", reason: "unknown_plugin" }],
    ["match", { match: { config: { toy: { "deal size": 3 } } } }, { plugin: "toy", path: ".", reason: "invalid_key" }],
  ] as Array<[string, RulesetLayers, Record<string, Json>]>)(
    "a bad %s layer fails at creation with INVALID_CONFIG and key-only params",
    (layer, layers, params) => {
      const err = thrown(() => loadRuleset([toyPlugin()], layers));
      expect(err.code).toBe("INVALID_CONFIG");
      expect(err.params).toEqual({ layer, ...params });
      expect(err.redacted).toBe(false);
    },
  );

  test("the failing layer is named even when an earlier layer set the same key", () => {
    const err = thrown(() =>
      loadRuleset([nestedPlugin()], {
        preset: { config: { nest: { board: { size: 4 } } } },
        match: { config: { nest: { board: { shape: "round" } } } },
      }),
    );
    expect(err.params).toEqual({ layer: "match", plugin: "nest", path: "board.shape", reason: "enum" });
  });

  test("a preset section for a plugin this match lacks is skipped; in the match layer it is an error", () => {
    const shared: RulesetLayers["preset"] = { config: { toy: { dealSize: 3 }, ghost: { dealSize: "anything" } } };
    expect(loadRuleset([toyPlugin()], { preset: shared }).plugins.get("toy")!.config).toEqual({ dealSize: 3 });
    expect(loadRuleset([toyPlugin()], { preset: shared }).hash).toBe(
      loadRuleset([toyPlugin()], { preset: { config: { toy: { dealSize: 3 } } } }).hash,
    );
    expect(thrown(() => loadRuleset([toyPlugin()], { match: shared })).params).toEqual({
      layer: "match",
      plugin: "ghost",
      path: ".",
      reason: "unknown_plugin",
    });
  });

  test("a bad preset is refused even when the match layer would overwrite the bad value", () => {
    const err = thrown(() =>
      loadRuleset([toyPlugin()], {
        preset: { config: { toy: { dealSize: "x" } } },
        match: { config: { toy: { dealSize: 3 } } },
      }),
    );
    expect(err.params).toEqual({ layer: "preset", plugin: "toy", path: "dealSize", reason: "type" });
  });

  test("a __proto__ key in a layer stays an own key and is refused, never merged into the prototype", () => {
    // JSON.parse makes "__proto__" an own property, as a preset file read from disk would.
    const layer = JSON.parse('{"config":{"nest":{"__proto__":{"sneaky":99}}}}') as RulesetLayers["match"];
    const err = thrown(() => loadRuleset([nestedPlugin()], { match: layer! }));
    expect(err.params).toEqual({ layer: "match", plugin: "nest", path: "__proto__", reason: "unknown_key" });
    expect(({} as Record<string, unknown>).sneaky).toBeUndefined();

    const open = loadRuleset([toyPlugin()], {
      match: JSON.parse('{"config":{"toy":{"dealSize":3}}}'),
    }).plugins.get("toy")!.config as Record<string, unknown>;
    expect(open.sneaky).toBeUndefined();
  });

  test("a layer's shape is checked before its content", () => {
    const cases: Array<[unknown, Record<string, Json>]> = [
      [[], { layer: "match", path: ".", reason: "type" }],
      [{ plugins: ["toy"] }, { layer: "match", path: "plugins", reason: "unknown_key" }],
      [{ config: [] }, { layer: "match", path: "config", reason: "type" }],
      [{ config: null }, { layer: "match", path: "config", reason: "type" }],
      [{ conflicts: null }, { layer: "match", path: "conflicts", reason: "type" }],
      [{ conflicts: { rules: null } }, { layer: "match", path: "conflicts.rules", reason: "type" }],
      [{ conflicts: { order: [] } }, { layer: "match", path: "conflicts.order", reason: "type" }],
      [{ conflicts: { winners: {} } }, { layer: "match", path: "conflicts.winners", reason: "unknown_key" }],
      [{ conflicts: { rules: { "a.slot": 1 } } }, { layer: "match", path: "conflicts.rules.a.slot", reason: "type" }],
      [{ conflicts: { order: { p: "x" } } }, { layer: "match", path: "conflicts.order.p", reason: "type" }],
      [{ conflicts: { order: { p: ["a", "a"] } } }, { layer: "match", path: "conflicts.order.p.1", reason: "duplicate_entry" }],
    ];
    for (const [match, params] of cases) {
      const err = thrown(() => loadRuleset([toyPlugin()], { match } as RulesetLayers));
      expect({ code: err.code, params: err.params }).toEqual({ code: "INVALID_CONFIG", params });
    }
  });

  test("plugin text in a layer never reaches error params", () => {
    const err = thrown(() => loadRuleset([toyPlugin()], { match: { config: { "drop table; --": {} } } }));
    expect(err.params).toEqual({ layer: "match", plugin: null, path: ".", reason: "unknown_plugin" });
    expect(toErrorInfo(err).redacted).toBe(true);
  });

  test("invalid plugin defaults are a config error of the defaults layer", () => {
    const bundle = toyPlugin();
    const err = thrown(() => loadRuleset([{ ...bundle, config: { dealSize: 0 } }]));
    expect(err.params).toEqual({ layer: "defaults", plugin: "toy", path: "dealSize", reason: "minimum" });
  });

  test("a plugin with defaults but no schema, or an unsupported schema, does not load", () => {
    const bundle = toyPlugin();
    const { configSchema: _drop, ...noSchema } = bundle;
    expect(thrown(() => loadRuleset([noSchema])).params).toEqual({
      reason: "missing_config_schema",
      plugin: "toy",
    });
    const err = thrown(() =>
      loadRuleset([{ ...bundle, configSchema: { type: "object", properties: { dealSize: { const: 2 } } } }]),
    );
    expect({ code: err.code, params: err.params }).toEqual({
      code: "PLUGIN_LOAD",
      params: { reason: "invalid_config_schema", plugin: "toy", path: "dealSize", problem: "unsupported_keyword", keyword: "const" },
    });
  });

  test("a plugin without config accepts no overrides", () => {
    const bare: PluginBundle = { manifest: { id: "bare", version: "0.1.0", engineApi: "^0.1" }, handlers: {} };
    expect(loadRuleset([bare]).plugins.get("bare")!.config).toBeNull();
    expect(thrown(() => loadRuleset([bare], { preset: { config: { bare: {} } } })).params).toEqual({
      layer: "preset",
      plugin: "bare",
      path: ".",
      reason: "no_schema",
    });
  });

  test("handlers read the merged config through ctx.config()", () => {
    const ruleset = loadRuleset([nestedPlugin()], { match: { config: { nest: { board: { size: 8 } } } } });
    const { match } = startMatch(ruleset, { matchId: "m", seats: ["ann"], seed: 1 });
    const outcome = submit(ruleset, match, { type: "peek", seat: "ann" }).outcome;
    expect(outcome).toEqual({
      status: "rejected",
      error: { kind: "rule", code: "PEEK", plugin: "nest", params: { size: 8 } },
    } as never);
  });
});
