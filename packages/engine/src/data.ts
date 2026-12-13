import { kernelError } from "./errors.js";

/** The only values allowed to cross the plugin ↔ kernel boundary (§A6: data only). */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Deep-frozen JSON. */
export type FrozenJson = null | boolean | number | string | readonly FrozenJson[] | { readonly [key: string]: FrozenJson };

/**
 * The type of a value the kernel has deep-frozen: every level is read-only.
 * The open `Json` type maps to `FrozenJson` directly, so recursion stops.
 */
export type Frozen<T> = [T] extends [Json] ? ([Json] extends [T] ? FrozenJson : FrozenShape<T>) : FrozenShape<T>;

type FrozenShape<T> = T extends readonly (infer U)[]
  ? readonly Frozen<U>[]
  : T extends object
    ? { readonly [K in keyof T]: Frozen<T[K]> }
    : T;

const MAX_DEPTH = 64;
const MAX_NODES = 65_536;
const MAX_CANONICAL_NODES = 500_000;

/**
 * Identifiers, prompt keys, reason codes and key-shaped params: the only
 * strings the kernel lets plugin code put into prompts, rejections, error
 * outcomes, store/attr values, card records, pile keys and legal actions (§A6).
 */
export const KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

export function isKey(value: unknown): value is string {
  return typeof value === "string" && KEY_PATTERN.test(value);
}

/**
 * Recursively checks that every object property key and every leaf string
 * value in a plain JSON tree satisfies `KEY_PATTERN` (no free-text prose).
 */
export function hasOnlyKeys(value: Json): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "number") return true;
  if (typeof value === "string") return isKey(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!hasOnlyKeys(value[i]!)) return false;
    }
    return true;
  }
  for (const [key, item] of Object.entries(value)) {
    if (!isKey(key) || !hasOnlyKeys(item)) return false;
  }
  return true;
}

/** Ids declared in manifests (zones, ops, slots, hooks, cards): keys that start with a letter. */
export const ID_PATTERN = /^[A-Za-z][\w.:-]{0,63}$/;

/** Plugin ids: like `ID_PATTERN` without dots, so `<plugin>.<name>` hook ids parse unambiguously. */
export const PLUGIN_ID_PATTERN = /^[A-Za-z][\w:-]{0,63}$/;

/**
 * Deep-copies a value and proves it is plain JSON data: no functions, class
 * instances, Maps, symbols, bigints, NaN or Infinity. Object properties whose
 * value is `undefined` are dropped, as JSON would drop them.
 */
export function cloneData<T>(value: T, where: string): T {
  return walk(value, where, 0, null, { count: 0 }) as T;
}

/** Kernel-internal: like `cloneData`, tagging any DATA_BOUNDARY error with `owner`. */
export function cloneDataFor<T>(value: T, where: string, owner: object): T {
  return walk(value, where, 0, owner, { count: 0 }) as T;
}

function walk(value: unknown, where: string, depth: number, owner: object | null, nodes: { count: number }): Json {
  if (depth > MAX_DEPTH) {
    throw kernelError("DATA_BOUNDARY", { where, reason: "too_deep" }, { owner });
  }
  if (++nodes.count > MAX_NODES) {
    throw kernelError("DATA_BOUNDARY", { where, reason: "too_large" }, { owner });
  }
  if (value === null) return null;
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      if (!Number.isFinite(value)) {
        throw kernelError("DATA_BOUNDARY", { where, reason: "non_finite_number" }, { owner });
      }
      return value;
    case "object": {
      if (Array.isArray(value)) {
        // Plain arrays only, read by index: an own `map` or a subclass would
        // otherwise run plugin code that returns anything it likes.
        if (Object.getPrototypeOf(value) !== Array.prototype) {
          throw kernelError("DATA_BOUNDARY", { where, reason: "non_plain_array" }, { owner });
        }
        const out: Json[] = [];
        for (let i = 0; i < value.length; i++) {
          const item: unknown = value[i];
          if (item === undefined) {
            throw kernelError("DATA_BOUNDARY", { where, reason: "undefined_in_array" }, { owner });
          }
          out.push(walk(item, where, depth + 1, owner, nodes));
        }
        return out;
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw kernelError("DATA_BOUNDARY", { where, reason: "non_plain_object" }, { owner });
      }
      const out: { [key: string]: Json } = {};
      for (const key of Object.keys(value)) {
        const item = (value as Record<string, unknown>)[key];
        if (item === undefined) continue;
        // defineProperty: a "__proto__" key stays an own property instead of
        // replacing the copy's prototype.
        Object.defineProperty(out, key, {
          value: walk(item, where, depth + 1, owner, nodes),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    default:
      throw kernelError("DATA_BOUNDARY", { where, reason: `unsupported_${typeof value}` }, { owner });
  }
}

/** Freezes a JSON value in place, recursively: registry data, events, choices, outcomes and open records. */
export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

/** JSON with object keys sorted, so equal data always serialises identically. */
export function canonicalJson(value: unknown): string {
  return canonicalWalk(value, 0, { count: 0 }, null);
}

function canonicalWalk(value: unknown, depth: number, nodes: { count: number }, owner: object | null): string {
  if (depth > MAX_DEPTH) {
    throw kernelError("DATA_BOUNDARY", { where: "canonicalJson", reason: "too_deep" }, { owner });
  }
  if (++nodes.count > MAX_CANONICAL_NODES) {
    throw kernelError("DATA_BOUNDARY", { where: "canonicalJson", reason: "too_large" }, { owner });
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalWalk(item, depth + 1, nodes, owner)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalWalk(record[key], depth + 1, nodes, owner)}`);
  return `{${entries.join(",")}}`;
}

export function dataEqual(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/** Kernel-internal: like `dataEqual`, tagging any DATA_BOUNDARY error with `owner`. */
export function dataEqualFor(a: unknown, b: unknown, owner: object): boolean {
  return canonicalWalk(a, 0, { count: 0 }, owner) === canonicalWalk(b, 0, { count: 0 }, owner);
}

/** sha256 of the canonical serialisation. Deterministic; no I/O. */
export function hashData(value: unknown): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(canonicalJson(value));
  return Array.from(hasher.digest(), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
