import { deepFreeze, isKey, type Frozen, type Json } from "./data.js";

const KERNEL_ERROR_CODES = [
  "NONDETERMINISM",
  "BUDGET_EXCEEDED",
  "DATA_BOUNDARY",
  "HANDLER_ERROR",
  "INTERNAL_ERROR",
  "INVALID_REJECT",
  "PLUGIN_LOAD",
  "INVALID_CONFIG",
  "RULE_CONFLICT",
  "UNKNOWN_SEAT",
  "UNKNOWN_ACTION",
  "UNKNOWN_OP",
  "UNKNOWN_HANDLER",
  "UNKNOWN_SLOT",
  "UNKNOWN_QUERY",
  "UNKNOWN_CARD",
  "UNKNOWN_ZONE",
  "UNKNOWN_STORE",
  "UNKNOWN_ATTR",
  "INVALID_PILE_REF",
  "CARD_NOT_IN_PILE",
  "DUPLICATE_CARD",
  "PRIMITIVE_OUTSIDE_OP",
  "OP_NOT_ALLOWED",
  "CHOICE_NOT_ALLOWED",
  "INVALID_CHOICE_SPEC",
  "INVALID_INTERCEPTOR_RESULT",
  "INVALID_ANSWER",
  "INVALID_ACTION",
  "INVALID_ARGUMENT",
  "MATCH_FINISHED",
  "RESOLUTION_OPEN",
  "NO_OPEN_RESOLUTION",
  "NOT_PENDING_CHOOSER",
  "STALE_CONTEXT",
] as const;

export type KernelErrorCode = (typeof KERNEL_ERROR_CODES)[number];
const KNOWN_CODES: ReadonlySet<string> = new Set(KERNEL_ERROR_CODES);

/**
 * Errors raised by the kernel itself. `code` is a stable identifier and
 * `params` carries typed data; there is no free text meant for players.
 *
 * Params often echo an identifier that plugin code supplied (an op name, a
 * card id, a zone). They are copied at construction into frozen JSON holding
 * only key-shaped strings (§A6): a disallowed value becomes null, a disallowed
 * key or an accessor property is dropped, an undefined value is dropped as
 * JSON does, and `redacted` is set for everything but the last. The instance
 * is frozen, so plugin code that catches it cannot rewrite it; a subclass
 * cannot declare instance fields.
 *
 * The class is exported, so plugin code can construct one: the kernel never
 * trusts an instance for its class, only one it created (`kernelError`).
 */
export class KernelError extends Error {
  // Inherited from Error and frozen with the instance; typed to match.
  declare readonly message: string;
  declare readonly name: string;
  declare readonly stack?: string;
  declare readonly cause?: unknown;
  readonly code: KernelErrorCode;
  readonly params: Frozen<Record<string, Json>>;
  readonly redacted: boolean;

  constructor(code: KernelErrorCode, params: Record<string, Json> = {}, options: { redacted?: boolean } = {}) {
    const known = KNOWN_CODES.has(code) ? code : "INTERNAL_ERROR";
    const safe = scrubParams(params);
    super(`${known} ${JSON.stringify(safe.params)}`);
    this.name = "KernelError";
    this.code = known;
    this.params = safe.params;
    this.redacted = options.redacted === true || safe.redacted || known !== code;
    Object.freeze(this);
  }
}

/**
 * A rule violation. The kernel creates one when plugin code calls
 * `ctx.reject(code, params)`; one constructed by plugin code is not trusted.
 * Sanitised and frozen like `KernelError`.
 */
export class RuleViolation extends Error {
  declare readonly message: string;
  declare readonly name: string;
  declare readonly stack?: string;
  declare readonly cause?: unknown;
  readonly plugin: string;
  readonly code: string;
  readonly params: Frozen<Record<string, Json>>;
  readonly redacted: boolean;

  constructor(plugin: string, code: string, params: Record<string, Json> = {}, options: { redacted?: boolean } = {}) {
    const safe = scrubParams(params);
    const safePlugin = isKey(plugin) ? plugin : "";
    const safeCode = isKey(code) ? code : "INVALID_REJECT";
    super(`${safePlugin}.${safeCode} ${JSON.stringify(safe.params)}`);
    this.name = "RuleViolation";
    this.plugin = safePlugin;
    this.code = safeCode;
    this.params = safe.params;
    this.redacted = options.redacted === true || safe.redacted || safePlugin !== plugin || safeCode !== code;
    Object.freeze(this);
  }
}

/** Serialisable, frozen error description returned in `fault` results and outcomes. */
export interface ErrorInfo {
  readonly kind: "kernel" | "rule";
  readonly code: string;
  readonly plugin?: string;
  readonly params: Frozen<Record<string, Json>>;
  /**
   * Set when something that may have been plugin text was removed or replaced:
   * a param value, key or accessor, an unknown code, or a non-key plugin id.
   */
  readonly redacted?: true;
}

// ---------------------------------------------------------------------------
// Provenance. The classes are exported, so `instanceof` proves nothing about
// who made an error. Kernel code running inside a `Run` passes that run's
// opaque owner token when creating errors; a run trusts only errors minted for
// its own token (`mintedBy`), so an error built by plugin code, saved from an
// earlier run, or raised by a nested/external kernel call is never trusted.
// ---------------------------------------------------------------------------

const minted = new WeakMap<object, object>();

/** Kernel-internal: a `KernelError`, optionally tagged as minted for a run's `owner` token. */
export function kernelError(
  code: KernelErrorCode,
  params: Record<string, Json> = {},
  options: { redacted?: boolean; owner?: object | null } = {},
): KernelError {
  const err = new KernelError(code, params, options);
  if (options.owner) minted.set(err, options.owner);
  return err;
}

/** Kernel-internal: a `RuleViolation` (from `ctx.reject`), tagged as minted for `owner`. */
export function ruleViolation(
  plugin: string,
  code: string,
  params: Record<string, Json>,
  owner: object | null = null,
): RuleViolation {
  const err = new RuleViolation(plugin, code, params);
  if (owner) minted.set(err, owner);
  return err;
}

/** Whether the kernel made `err` for `owner`. Reads no property of `err`, so no plugin code runs. */
export function mintedBy(owner: object, err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  return minted.get(err) === owner;
}

/**
 * Every error a seat can receive passes through here, and it never throws.
 * Instances are re-checked even though constructors sanitise them, because an
 * object can pass `instanceof` without running a constructor
 * (`Object.create(KernelError.prototype, …)`): the code must be a known kernel
 * code or a key, params are scrubbed again, and any exception raised while
 * reading the object (a proxy trap, a getter) yields INTERNAL_ERROR.
 */
export function toErrorInfo(err: unknown): ErrorInfo {
  try {
    return Object.freeze(describe(err)); // params are already deep-frozen
  } catch {
    return internalError();
  }
}

/** A host-facing copy of any error: a fresh, frozen kernel error or rule violation built from `toErrorInfo`. */
export function toHostError(err: unknown): KernelError | RuleViolation {
  const info = toErrorInfo(err);
  const options = { redacted: info.redacted === true };
  const params = info.params as Record<string, Json>; // copied again by the constructor
  return info.kind === "rule"
    ? new RuleViolation(info.plugin ?? "", info.code, params, options)
    : new KernelError(info.code as KernelErrorCode, params, options);
}

function internalError(): ErrorInfo {
  // Its text may come from plugin code or the runtime, so it is never copied (§A6).
  return deepFreeze({ kind: "kernel", code: "INTERNAL_ERROR", params: {} });
}

function describe(err: unknown): ErrorInfo {
  if (err instanceof KernelError) {
    const code: unknown = err.code;
    const known = typeof code === "string" && KNOWN_CODES.has(code);
    const safe = scrubParams(err.params);
    if (safe.failed) return internalError();
    const redacted = safe.redacted || !known || err.redacted === true;
    return {
      kind: "kernel",
      code: known ? (code as string) : "INTERNAL_ERROR",
      params: safe.params,
      ...(redacted ? { redacted: true as const } : {}),
    };
  }
  if (err instanceof RuleViolation) {
    const code: unknown = err.code;
    const plugin: unknown = err.plugin;
    const safe = scrubParams(err.params);
    if (safe.failed) return internalError();
    const redacted = safe.redacted || !isKey(code) || !isKey(plugin) || err.redacted === true;
    return {
      kind: "rule",
      code: isKey(code) ? code : "INVALID_REJECT",
      ...(isKey(plugin) ? { plugin } : {}),
      params: safe.params,
      ...(redacted ? { redacted: true as const } : {}),
    };
  }
  return internalError();
}

const MAX_PARAM_DEPTH = 8;
const MAX_PARAM_ENTRIES = 4096;

interface Scrubbed {
  params: Frozen<Record<string, Json>>;
  redacted: boolean;
  failed: boolean;
}

/**
 * Copies params into frozen JSON with only key-shaped strings and keys. Reads
 * own data properties through descriptors, so getters never run; a proxy trap
 * may still run and throw, which yields empty params and `failed`.
 */
function scrubParams(params: unknown): Scrubbed {
  const flag = { redacted: false };
  try {
    const value = scrub(params, flag, 0);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return { params: Object.freeze({}), redacted: true, failed: false };
    }
    return { params: deepFreeze(value) as Frozen<Record<string, Json>>, redacted: flag.redacted, failed: false };
  } catch {
    return { params: Object.freeze({}), redacted: true, failed: true };
  }
}

function scrub(value: unknown, flag: { redacted: boolean }, depth: number): Json {
  switch (typeof value) {
    case "boolean":
      return value;
    case "number":
      if (Number.isFinite(value)) return value;
      break;
    case "string":
      if (isKey(value)) return value;
      break;
    case "object": {
      if (value === null) return null;
      if (depth >= MAX_PARAM_DEPTH) break;
      const isArray = Array.isArray(value);
      const proto = Object.getPrototypeOf(value);
      if (proto !== null && proto !== (isArray ? Array.prototype : Object.prototype)) break;
      return isArray ? scrubArray(value, flag, depth) : scrubObject(value, flag, depth);
    }
  }
  flag.redacted = true;
  return null;
}

function scrubArray(value: object, flag: { redacted: boolean }, depth: number): Json {
  const length: unknown = Reflect.getOwnPropertyDescriptor(value, "length")?.value;
  if (typeof length !== "number" || length > MAX_PARAM_ENTRIES) {
    flag.redacted = true;
    return null;
  }
  const out: Json[] = [];
  for (let i = 0; i < length; i++) {
    const desc = Reflect.getOwnPropertyDescriptor(value, String(i));
    if (!desc || !("value" in desc)) {
      flag.redacted = true;
      out.push(null);
    } else if (desc.value === undefined) {
      out.push(null); // as JSON does
    } else {
      out.push(scrub(desc.value, flag, depth + 1));
    }
  }
  return out;
}

function scrubObject(value: object, flag: { redacted: boolean }, depth: number): Json {
  const out: Record<string, Json> = {};
  const keys = Reflect.ownKeys(value);
  if (keys.length > MAX_PARAM_ENTRIES) {
    flag.redacted = true;
    return null;
  }
  for (const key of keys) {
    const desc = Reflect.getOwnPropertyDescriptor(value, key);
    if (!desc || !desc.enumerable) continue;
    if ("value" in desc && desc.value === undefined) continue; // as JSON does
    if (typeof key !== "string" || !isKey(key) || !("value" in desc)) {
      flag.redacted = true;
      continue;
    }
    // defineProperty, so a "__proto__" key stays an own data property.
    Object.defineProperty(out, key, {
      value: scrub(desc.value, flag, depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}
