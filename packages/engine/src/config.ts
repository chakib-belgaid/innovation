import { canonicalJson, cloneData, dataEqual, isKey, type Json } from "./data.js";
import { kernelError, type KernelError } from "./errors.js";

/**
 * Layered match configuration (§A7). Each plugin ships default config and a
 * schema; a preset and the match's own overrides are applied on top:
 *
 *   plugin defaults (namespaced by plugin id) ← preset ← match
 *
 * Objects merge key by key; any other value (arrays included) replaces what
 * was there. After every layer the merged value is checked against the
 * plugin's schema, so the first failure names the layer that caused it.
 *
 * Schemas use a JSON-Schema subset, compiled once at load. A keyword outside
 * the subset is a load error rather than ignored, so a schema never looks
 * stricter than it is.
 */

/** Where a config value came from. Errors name it as `layer`. */
export type ConfigLayerName = "defaults" | "preset" | "match";

/** One layer above plugin defaults: a preset file, or a match's own overrides. */
export interface ConfigLayer {
  /** Partial config per plugin id. */
  config?: Record<string, Json>;
  conflicts?: ConflictsConfig;
}

/** How plugin conflicts are settled (§A4). Read only at match creation. */
export interface ConflictsConfig {
  /** Rule slot id → id of the plugin whose implementation runs. */
  rules?: Record<string, string>;
  /** Additive point id → hook ids, in run order. */
  order?: Record<string, string[]>;
}

export interface RulesetLayers {
  preset?: ConfigLayer;
  match?: ConfigLayer;
}

// ---------------------------------------------------------------------------
// Schema subset
// ---------------------------------------------------------------------------

const JSON_TYPES = ["object", "array", "string", "number", "integer", "boolean", "null"] as const;
type JsonType = (typeof JSON_TYPES)[number];

/** Keywords that only describe; they never change what validates. */
const ANNOTATIONS = new Set(["$schema", "$id", "$comment", "title", "description", "default", "examples"]);
const KEYWORDS = new Set([
  "type",
  "enum",
  "minimum",
  "maximum",
  "properties",
  "required",
  "additionalProperties",
  "patternProperties",
  "items",
  "uniqueItems",
]);

export interface SchemaNode {
  readonly types: readonly JsonType[] | null;
  readonly enum: readonly Json[] | null;
  readonly minimum: number | null;
  readonly maximum: number | null;
  readonly properties: ReadonlyMap<string, SchemaNode>;
  readonly required: readonly string[];
  readonly patternProperties: ReadonlyArray<{ readonly pattern: RegExp; readonly schema: SchemaNode }>;
  /** `true` (the JSON-Schema default) accepts any extra key; `false` rejects it; a node checks it. */
  readonly additionalProperties: boolean | SchemaNode;
  readonly items: SchemaNode | null;
  readonly uniqueItems: boolean;
}

/**
 * A problem in a schema. `path` names the schema node: property names, with
 * `items`, `pattern` or `additional` for the node under that keyword.
 */
export interface SchemaProblem {
  path: string;
  problem: string;
  keyword?: string;
}

class SchemaFault {
  constructor(readonly info: SchemaProblem) {}
}

function isObject(value: unknown): value is Record<string, Json> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function join(path: string, key: string | number): string {
  return path === "." ? String(key) : `${path}.${key}`;
}

const MAX_PATTERN_LENGTH = 128;
const MAX_BRACE_REPEAT = 64;
const MAX_VARIABLE_QUANTIFIERS = 3;

/**
 * Escape- and character-class-aware linear-time regex validator for
 * `patternProperties`. Rejects patterns over 128 chars, backreferences
 * (`\1`–`\9`, `\k<...>`), lookarounds (`(?=`, `(?!`, `(?<=`, `(?<!`),
 * quantified groups (`(...)` followed by `*`/`+`/`?`/`{...}`), nested or
 * stacked quantifiers, large brace counts (`> 64`), and > 3 variable-length
 * quantifiers (preventing polynomial `a*a*...b` backtracking blowups on
 * 64-char keys).
 */
export function isSafePattern(source: string): boolean {
  if (source.length > MAX_PATTERN_LENGTH) return false;
  let inClass = false;
  let lastToken: "none" | "atom" | "group" | "quantifier" | "assertion" = "none";
  let variableQuantifiers = 0;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === "\\") {
      if (i + 1 >= source.length) return false;
      const next = source[i + 1]!;
      if (inClass) {
        if ((next === "u" || next === "p" || next === "P") && source[i + 2] === "{") {
          const close = source.indexOf("}", i + 3);
          if (close === -1) return false;
          i = close;
        } else {
          i++;
        }
        continue;
      }
      // Outside character class: forbid numeric and named backreferences.
      if ((next >= "1" && next <= "9") || next === "k") return false;
      if (next === "b" || next === "B") {
        lastToken = "assertion";
        i++;
        continue;
      }
      if ((next === "u" || next === "p" || next === "P") && source[i + 2] === "{") {
        const close = source.indexOf("}", i + 3);
        if (close === -1) return false;
        i = close;
      } else if (next === "u") {
        if (i + 5 >= source.length) return false;
        i += 5;
      } else if (next === "x") {
        if (i + 3 >= source.length) return false;
        i += 3;
      } else if (next === "c") {
        if (i + 2 >= source.length) return false;
        i += 2;
      } else {
        i++;
      }
      lastToken = "atom";
      continue;
    }

    if (inClass) {
      if (ch === "]") {
        inClass = false;
        lastToken = "atom";
      }
      continue;
    }

    if (ch === "[") {
      inClass = true;
      continue;
    }

    if (ch === "(") {
      if (source[i + 1] === "?") {
        const marker = source[i + 2];
        if (marker === ":") {
          i += 2;
        } else if (marker === "<") {
          const after = source[i + 3];
          // Reject lookbehinds (?<= and (?<!; allow named capturing groups (?<name>.
          if (after === "=" || after === "!" || after === undefined) return false;
          const close = source.indexOf(">", i + 3);
          if (close === -1) return false;
          i = close;
        } else {
          // Reject lookaheads (?= / (?! and any unsupported (?... group forms.
          return false;
        }
      }
      lastToken = "none";
      continue;
    }

    if (ch === ")") {
      lastToken = "group";
      continue;
    }

    if (ch === "|") {
      lastToken = "none";
      continue;
    }

    if (ch === "^" || ch === "$") {
      lastToken = "assertion";
      continue;
    }

    if (ch === "*" || ch === "+" || ch === "?") {
      if (lastToken !== "atom") return false;
      if (++variableQuantifiers > MAX_VARIABLE_QUANTIFIERS) return false;
      lastToken = "quantifier";
      continue;
    }

    if (ch === "{") {
      if (lastToken !== "atom") return false;
      const close = source.indexOf("}", i + 1);
      if (close === -1) return false;
      const body = source.slice(i + 1, close);
      const match = /^(\d+)(?:,(\d*))?$/.exec(body);
      if (!match) return false;
      const min = Number(match[1]);
      const hasComma = body.includes(",");
      const max = match[2] !== undefined && match[2].length > 0 ? Number(match[2]) : null;
      if (min > MAX_BRACE_REPEAT || (max !== null && (max > MAX_BRACE_REPEAT || max < min))) return false;
      if (hasComma && max !== min) {
        if (++variableQuantifiers > MAX_VARIABLE_QUANTIFIERS) return false;
      }
      i = close;
      lastToken = "quantifier";
      continue;
    }

    lastToken = "atom";
  }

  return !inClass;
}

/**
 * Compiles a schema of the supported subset. Throws `SchemaFault` with the
 * schema path for an unknown keyword, a malformed keyword value or an invalid
 * pattern.
 */
function compileNode(raw: Json, path: string): SchemaNode {
  const bad = (problem: string, keyword?: string): SchemaFault =>
    new SchemaFault({ path, problem, ...(keyword !== undefined ? { keyword } : {}) });
  if (!isObject(raw)) throw bad("not_an_object");
  for (const key of Object.keys(raw)) {
    if (!KEYWORDS.has(key) && !ANNOTATIONS.has(key)) throw bad("unsupported_keyword", key);
  }

  let types: JsonType[] | null = null;
  if (raw.type !== undefined) {
    const list = Array.isArray(raw.type) ? raw.type : [raw.type];
    if (list.length === 0) throw bad("invalid_value", "type");
    types = list.map((t) => {
      if (typeof t !== "string" || !(JSON_TYPES as readonly string[]).includes(t)) throw bad("invalid_value", "type");
      return t as JsonType;
    });
  }

  let enumValues: Json[] | null = null;
  if (raw.enum !== undefined) {
    if (!Array.isArray(raw.enum) || raw.enum.length === 0) throw bad("invalid_value", "enum");
    enumValues = raw.enum;
  }

  const bound = (keyword: "minimum" | "maximum"): number | null => {
    const value = raw[keyword];
    if (value === undefined) return null;
    if (typeof value !== "number") throw bad("invalid_value", keyword);
    return value;
  };

  const properties = new Map<string, SchemaNode>();
  if (raw.properties !== undefined) {
    if (!isObject(raw.properties)) throw bad("invalid_value", "properties");
    for (const [key, sub] of Object.entries(raw.properties)) {
      if (!isKey(key)) throw bad("invalid_property_name", "properties");
      properties.set(key, compileNode(sub, join(path, key)));
    }
  }

  const required: string[] = [];
  if (raw.required !== undefined) {
    if (!Array.isArray(raw.required)) throw bad("invalid_value", "required");
    for (const key of raw.required) {
      if (typeof key !== "string" || !isKey(key)) throw bad("invalid_value", "required");
      required.push(key);
    }
  }

  const patternProperties: Array<{ pattern: RegExp; schema: SchemaNode }> = [];
  if (raw.patternProperties !== undefined) {
    if (!isObject(raw.patternProperties)) throw bad("invalid_value", "patternProperties");
    for (const [source, sub] of Object.entries(raw.patternProperties)) {
      if (!isSafePattern(source)) {
        throw bad("invalid_pattern", "patternProperties");
      }
      let pattern: RegExp;
      try {
        pattern = new RegExp(source, "u");
      } catch {
        throw bad("invalid_pattern", "patternProperties");
      }
      patternProperties.push({ pattern, schema: compileNode(sub, join(path, "pattern")) });
    }
  }

  let additionalProperties: boolean | SchemaNode = true;
  if (raw.additionalProperties !== undefined) {
    additionalProperties =
      typeof raw.additionalProperties === "boolean"
        ? raw.additionalProperties
        : compileNode(raw.additionalProperties, join(path, "additional"));
  }

  let items: SchemaNode | null = null;
  if (raw.items !== undefined) {
    if (!isObject(raw.items)) throw bad("invalid_value", "items");
    items = compileNode(raw.items, join(path, "items"));
  }

  let uniqueItems = false;
  if (raw.uniqueItems !== undefined) {
    if (typeof raw.uniqueItems !== "boolean") throw bad("invalid_value", "uniqueItems");
    uniqueItems = raw.uniqueItems;
  }

  return {
    types,
    enum: enumValues,
    minimum: bound("minimum"),
    maximum: bound("maximum"),
    properties,
    required,
    patternProperties,
    additionalProperties,
    items,
    uniqueItems,
  };
}

/** Compiles a plugin's config schema, or returns the problem. */
export function compileSchema(raw: unknown): SchemaNode | SchemaProblem {
  try {
    return compileNode(cloneData(raw as Json, "config_schema"), ".");
  } catch (err) {
    if (err instanceof SchemaFault) return err.info;
    throw err;
  }
}

export function isSchemaProblem(value: SchemaNode | SchemaProblem): value is SchemaProblem {
  return "problem" in value;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** The first violation found, with the dotted key path of the offending value ("." is the root). */
export interface ConfigProblem {
  path: string;
  reason: string;
}

function typeOf(value: Json): JsonType {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value as "string" | "boolean" | "object";
}

function typeMatches(types: readonly JsonType[], value: Json): boolean {
  const actual = typeOf(value);
  return types.includes(actual) || (actual === "integer" && types.includes("number"));
}

/**
 * Checks `value` against `node`. Keys are checked in a fixed order (required
 * keys in schema order, then the value's keys in insertion order), so the
 * reported problem is deterministic.
 */
export function validate(node: SchemaNode, value: Json, path = "."): ConfigProblem | null {
  if (node.types && !typeMatches(node.types, value)) return { path, reason: "type" };
  if (node.enum && !node.enum.some((allowed) => dataEqual(allowed, value))) return { path, reason: "enum" };
  if (typeof value === "number") {
    if (node.minimum !== null && value < node.minimum) return { path, reason: "minimum" };
    if (node.maximum !== null && value > node.maximum) return { path, reason: "maximum" };
  }
  if (Array.isArray(value)) {
    if (node.items) {
      for (let i = 0; i < value.length; i++) {
        const problem = validate(node.items, value[i]!, join(path, i));
        if (problem) return problem;
      }
    }
    if (node.uniqueItems) {
      const seen = new Set<string>();
      for (let i = 0; i < value.length; i++) {
        const key = canonicalJson(value[i]);
        if (seen.has(key)) return { path: join(path, i), reason: "duplicate_item" };
        seen.add(key);
      }
    }
  }
  if (isObject(value)) {
    for (const key of node.required) {
      if (!Object.hasOwn(value, key)) return { path: join(path, key), reason: "required" };
    }
    for (const key of Object.keys(value)) {
      // Config keys end up in error paths, which hold key-shaped strings only (§A6).
      if (!isKey(key)) return { path, reason: "invalid_key" };
      const child = join(path, key);
      const declared = node.properties.get(key);
      const patterned = node.patternProperties.filter((p) => p.pattern.test(key));
      if (declared) {
        const problem = validate(declared, value[key]!, child);
        if (problem) return problem;
      }
      for (const { schema } of patterned) {
        const problem = validate(schema, value[key]!, child);
        if (problem) return problem;
      }
      if (declared || patterned.length > 0) continue;
      if (node.additionalProperties === false) return { path: child, reason: "unknown_key" };
      if (node.additionalProperties !== true) {
        const problem = validate(node.additionalProperties, value[key]!, child);
        if (problem) return problem;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Merging
// ---------------------------------------------------------------------------

/** Objects merge key by key; anything else in `patch` replaces `lower`. Inputs are not modified. */
export function mergeConfig(lower: Json, patch: Json): Json {
  if (!isObject(lower) || !isObject(patch)) return cloneData(patch, "config");
  const out: Record<string, Json> = cloneData(lower, "config") as Record<string, Json>;
  for (const key of Object.keys(patch)) {
    const value = Object.hasOwn(out, key) ? mergeConfig(out[key]!, patch[key]!) : cloneData(patch[key]!, "config");
    // defineProperty: a "__proto__" key stays an own property.
    Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

export function invalidConfig(params: Record<string, Json>): KernelError {
  return kernelError("INVALID_CONFIG", params);
}

/** A checked copy of one layer: plain data with the expected shape, references not yet resolved. */
export interface ParsedLayer {
  name: Exclude<ConfigLayerName, "defaults">;
  config: Record<string, Json>;
  rules: Record<string, string>;
  order: Record<string, string[]>;
}

/**
 * A preset is shared by matches with different plugin sets, so in the preset
 * layer an entry naming a plugin this match does not load is skipped: a config
 * section, a `conflicts.rules` winner, a `conflicts.order` hook id (by its
 * `<plugin>.` prefix). An entry naming a loaded plugin stays strict. The match
 * layer is strict throughout: it is written for this match.
 */
export function skipsAbsentPlugins(layer: ParsedLayer): boolean {
  return layer.name === "preset";
}

/** Copies a layer and checks its shape. References to plugins, slots and hooks are checked by the loader. */
export function parseLayer(name: ParsedLayer["name"], raw: unknown): ParsedLayer {
  const layer = cloneData(raw as Json, `config_layer:${name}`);
  const fail = (path: string, reason: string): KernelError => invalidConfig({ layer: name, path, reason });
  if (!isObject(layer)) throw fail(".", "type");
  for (const key of Object.keys(layer)) {
    if (key !== "config" && key !== "conflicts") throw fail(isKey(key) ? key : ".", "unknown_key");
  }
  // An absent section is empty; a present one, null included, must be an object.
  const section = (holder: Record<string, Json>, key: string): Json => (Object.hasOwn(holder, key) ? holder[key]! : {});
  const config = section(layer, "config");
  if (!isObject(config)) throw fail("config", "type");

  const conflicts = section(layer, "conflicts");
  if (!isObject(conflicts)) throw fail("conflicts", "type");
  for (const key of Object.keys(conflicts)) {
    if (key !== "rules" && key !== "order") throw fail(isKey(key) ? `conflicts.${key}` : "conflicts", "unknown_key");
  }
  const rules = section(conflicts, "rules");
  if (!isObject(rules)) throw fail("conflicts.rules", "type");
  for (const [slot, plugin] of Object.entries(rules)) {
    if (!isKey(slot)) throw fail("conflicts.rules", "invalid_key");
    if (typeof plugin !== "string") throw fail(`conflicts.rules.${slot}`, "type");
  }
  const order = section(conflicts, "order");
  if (!isObject(order)) throw fail("conflicts.order", "type");
  for (const [point, list] of Object.entries(order)) {
    if (!isKey(point)) throw fail("conflicts.order", "invalid_key");
    if (!Array.isArray(list)) throw fail(`conflicts.order.${point}`, "type");
    const seen = new Set<string>();
    list.forEach((entry, i) => {
      if (typeof entry !== "string") throw fail(`conflicts.order.${point}.${i}`, "type");
      if (seen.has(entry)) throw fail(`conflicts.order.${point}.${i}`, "duplicate_entry");
      seen.add(entry);
    });
  }
  return {
    name,
    config,
    rules: rules as Record<string, string>,
    order: order as Record<string, string[]>,
  };
}
