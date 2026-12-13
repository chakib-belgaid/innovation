import type { HookRef } from "./conflicts.js";
import { canonicalJson, cloneData, cloneDataFor, dataEqual, dataEqualFor, deepFreeze, hasOnlyKeys, isKey, type Frozen, type Json } from "./data.js";
import {
  kernelError,
  mintedBy,
  ruleViolation,
  toErrorInfo,
  toHostError,
  KernelError,
  type ErrorInfo,
  type KernelErrorCode,
  type RuleViolation,
} from "./errors.js";
import { nextInt, seedToState, shuffleDeterministic } from "./rng.js";
import type { HandlerRef, Ruleset } from "./ruleset.js";
import type {
  Action,
  Answer,
  Audience,
  Budgets,
  CardId,
  CardRecord,
  ChoiceSpec,
  InsteadDecision,
  KernelState,
  KEvent,
  KEventBody,
  PendingChoice,
  Pile,
  PileRef,
  Seat,
  Visibility,
} from "./types.js";

export const DEFAULT_BUDGETS: Budgets = { ops: 20_000, decisions: 512, depth: 64, calls: 50_000 };

// ---------------------------------------------------------------------------
// Capability objects handed to plugin code. They are the only authority a
// handler has (§A6): no state references escape, every value is copied JSON.
// ---------------------------------------------------------------------------

export interface PileSnapshot {
  cards: CardId[];
  attrs: Record<string, Json>;
}

export interface Ctx {
  /** Id of the plugin whose handler holds this capability object. */
  readonly plugin: string;
  seats(): Seat[];
  card(id: CardId): Readonly<CardRecord>;
  /** Id of the plugin that registered `id`. */
  cardOwner(id: CardId): string;
  cardIds(): CardId[];
  pile(ref: PileRef): PileSnapshot;
  store<T = Json>(id: string, seat?: Seat): T;
  config<T = Json>(): T;
  finished(): boolean;
  /** Count of state-changing primitives so far in this resolution run. */
  changes(): number;
  hasHandler(plugin: string, handler: string): boolean;
  /** Whether a named op is registered in the loaded ruleset. */
  hasOp(name: string): boolean;
  /** Whether a named query is registered in the loaded ruleset. */
  hasQuery(id: string): boolean;
  /** Runs a named op. The only path to a state change. */
  op<T = Json>(name: string, args?: unknown): T;
  /** Calls a named handler of a plugin with JSON input; returns its JSON output. */
  invoke<T = Json>(plugin: string, handler: string, input?: unknown): T;
  /** Evaluates a named query and pipes its result through active modifiers (strictly read-only). */
  query<T = Json>(id: string, input?: unknown): T;
  /** Dispatches to the resolved winner of a declared rule slot. */
  slot<T = Json>(slotId: string, input?: unknown): T;
  /** Dispatches every hook registered on `point` in resolved order. */
  hook(point: string, input?: unknown): Json[];
  /** Pipes `initial` through every hook registered on `point` as `{ input, value }`. */
  reduceHook<T = Json>(point: string, input: unknown, initial: T): T;
  /**
   * Asks a seat to decide. Returns the recorded answer if one exists; otherwise
   * suspends the resolution by unwinding (§A5). Never catch what it throws.
   */
  choose(spec: ChoiceSpec): Answer;
  /** Rejects the current action as illegal under the rules. */
  reject(code: string, params?: Record<string, Json>): never;
}

/** Given only to op handlers: the kernel primitives that change state. */
export interface OpCtx extends Ctx {
  spawn(card: CardId, to: PileRef, at?: "top" | "bottom"): void;
  move(card: CardId, from: PileRef, to: PileRef, at?: "top" | "bottom"): void;
  setAttr(pile: PileRef, name: string, value: unknown): void;
  setStore(id: string, value: unknown, seat?: Seat): void;
  reveal(card: CardId, pile: PileRef, audience?: Audience): void;
  shuffle(pile: PileRef): void;
  randomInt(maxExclusive: number): number;
  /** Ends the match. Unwinds the resolution, which then commits. */
  finish(winners: Seat[], reason: string): never;
}

// ---------------------------------------------------------------------------
// Control signals. They unwind plugin code; the resolver turns them into results.
// ---------------------------------------------------------------------------

class Suspend {
  // Plugin code can catch this object and rethrow it. The resolver reads the
  // pending choice from its own record (`run.choices`), never from here.
  constructor(readonly choice: PendingChoice) {}
}

class MatchEnded {}

/**
 * Signals the kernel itself created, with the opaque token of the run that
 * created each. Plugin code can reach a signal's class through a caught
 * instance (`caught.constructor`), so `instanceof` proves nothing; and a
 * plugin can keep a genuine signal from an earlier run, so only a signal
 * issued by the current run counts. Keying by `run.token` (not `run`) avoids
 * pinning a finished `Run` in memory if plugin code holds onto a signal.
 */
const issued = new WeakMap<object, object>();

function issue<T extends object>(run: Run, signal: T): T {
  issued.set(signal, run.token);
  return Object.freeze(signal);
}

/** Whether `value` is a control signal issued by any run. */
function isSignal(value: unknown): boolean {
  return typeof value === "object" && value !== null && issued.has(value);
}

/** Whether `value` is a control signal issued by `run`. */
function issuedBy(run: Run, value: unknown): boolean {
  return typeof value === "object" && value !== null && issued.get(value) === run.token;
}


interface RunOptions {
  answers: readonly Answer[];
  expect: {
    events: readonly Frozen<KEvent>[];
    choices: readonly Frozen<PendingChoice>[];
    eventsAtChoice?: readonly number[];
  } | null;
  budgets: Budgets;
  allowOps: boolean;
  allowChoices: boolean;
  onPluginError?: (report: PluginErrorReport) => void;
}

/**
 * Host-side diagnostics only, never part of an outcome: something thrown in
 * plugin code that the kernel did not raise itself, with the plugin and the
 * handler it ran in. `handler` is "ctx" when it was thrown while a capability
 * read a plugin-supplied argument (a proxy trap, `toString`). A kernel error
 * kept past its run (STALE_CONTEXT, or one replayed from an earlier run) is
 * reported here too, as plugin-thrown.
 */
export interface PluginErrorReport {
  plugin: string;
  handler: string;
  error: unknown;
}

class Run {
  readonly events: Frozen<KEvent>[] = [];
  readonly choices: Frozen<PendingChoice>[] = [];
  readonly eventsAtChoice: number[] = [];
  opCount = 0;
  callCount = 0;
  depth = 0;
  /** >0 while inside a strictly read-only evaluation (query, modifier, visibility hook). */
  readOnlyDepth = 0;
  changes = 0;
  /**
   * First unwinding signal or fault; sticky so a swallowed one is re-raised.
   * Only this exact object is trusted when it comes back through plugin code.
   */
  abort: unknown = null;
  closed = false;
  readonly frames: number[] = [];
  frameSeq = 0;
  readonly pluginStack: string[] = [];
  /** Opaque provenance token for errors and signals minted by this run. */
  readonly token: object = Object.freeze({});

  constructor(
    readonly ruleset: Ruleset,
    readonly state: KernelState,
    readonly options: RunOptions,
  ) {}

  currentPlugin(): string {
    return this.pluginStack[this.pluginStack.length - 1] ?? "kernel";
  }

  error(code: KernelErrorCode, params: Record<string, Json> = {}): KernelError {
    return kernelError(code, params, { owner: this.token });
  }

  violation(plugin: string, code: string, params: Record<string, Json>): RuleViolation {
    return ruleViolation(plugin, code, params, this.token);
  }

  clone<T>(value: T, where: string): T {
    return cloneDataFor(value, where, this.token);
  }

  /**
   * Records `error` as the abort unless one is recorded already; a fault
   * replaces a pending control signal. Returns the recorded abort, so every
   * throw site raises the one object the kernel will recognise.
   */
  fail(error: unknown): unknown {
    if (this.abort === null || (isSignal(this.abort) && !isSignal(error))) this.abort = error;
    return this.abort;
  }

  /**
   * Classifies something thrown while kernel code ran on a plugin's behalf.
   * Kernel errors minted for this run pass; anything else is plugin code that
   * ran inside a capability (a proxy trap, `toString`, or an error from an
   * external/nested kernel call), reported to the host and turned into a
   * handler error without its text.
   */
  admit(plugin: string, err: unknown): unknown {
    if (err === this.abort || issuedBy(this, err) || mintedBy(this.token, err)) return err;
    reportPluginError(this, { plugin, handler: "ctx", error: err });
    return this.error("HANDLER_ERROR", { plugin, handler: "ctx", reason: "argument_threw" });
  }

  emit(body: KEventBody): void {
    // Events never share objects with the working state, so a consumer mutating
    // an event cannot reach committed state. Each event is frozen here; the
    // arrays that hold them are frozen by the match API, which seals what it
    // returns except committed state.
    const event = deepFreeze(structuredClone({ seq: this.state.eventSeq++, ...body })) as KEvent;
    const index = this.events.length;
    const expected = this.options.expect?.events[index];
    if (expected !== undefined && !dataEqualFor(expected, event, this.token)) {
      throw this.fail(
        this.error("NONDETERMINISM", {
          at: "event",
          index,
          plugin: this.currentPlugin(),
          stack: [...this.pluginStack],
        }),
      );
    }
    this.events.push(event);
  }
}

// ---------------------------------------------------------------------------
// Piles and visibility
// ---------------------------------------------------------------------------

export function pileKey(ref: PileRef): string {
  return `${ref.zone}|${ref.seat ?? ""}|${ref.key ?? ""}`;
}

function normaliseRef(run: Run, raw: unknown): PileRef {
  const ref = run.clone(raw, "pile_ref") as PileRef;
  if (ref === null || typeof ref !== "object" || typeof ref.zone !== "string") {
    throw run.error("INVALID_PILE_REF", { reason: "shape" });
  }
  const zone = run.ruleset.zones.get(ref.zone);
  if (!zone) throw run.error("UNKNOWN_ZONE", { zone: ref.zone });
  if (zone.owner === "seat") {
    if (typeof ref.seat !== "string" || !run.state.seats.includes(ref.seat)) {
      throw run.error("INVALID_PILE_REF", { zone: ref.zone, reason: "seat" });
    }
  } else if (ref.seat !== undefined) {
    throw run.error("INVALID_PILE_REF", { zone: ref.zone, reason: "shared_zone_has_seat" });
  }
  if (zone.keyed) {
    if (typeof ref.key !== "string" || !isKey(ref.key)) {
      throw run.error("INVALID_PILE_REF", { zone: ref.zone, reason: "key" });
    }
  } else if (ref.key !== undefined) {
    throw run.error("INVALID_PILE_REF", { zone: ref.zone, reason: "unkeyed_zone_has_key" });
  }
  const out: PileRef = { zone: ref.zone };
  if (ref.seat !== undefined) out.seat = ref.seat;
  if (ref.key !== undefined) out.key = ref.key;
  return out;
}

function defaultAttrs(run: Run, zoneId: string): Record<string, Json> {
  const attrs: Record<string, Json> = {};
  for (const [name, decl] of Object.entries(run.ruleset.zones.get(zoneId)?.attrs ?? {})) {
    attrs[name] = run.clone(decl.initial, "attr_initial");
  }
  return attrs;
}

function getPile(run: Run, ref: PileRef): Pile | undefined {
  return run.state.piles[pileKey(ref)];
}

function ensurePile(run: Run, ref: PileRef): Pile {
  const key = pileKey(ref);
  let pile = run.state.piles[key];
  if (!pile) {
    pile = { ref, cards: [], attrs: defaultAttrs(run, ref.zone) };
    run.state.piles[key] = pile;
  }
  return pile;
}

export function canSee(visibility: Visibility, viewer: Seat | null, owner: Seat | undefined): boolean {
  if (visibility === "all") return true;
  if (visibility === "owner") return viewer !== null && owner !== undefined && viewer === owner;
  return false;
}

export function audienceOf(visibility: Visibility, owner: Seat | undefined): Audience {
  if (visibility === "all") return "all";
  if (visibility === "owner" && owner !== undefined) return [owner];
  return [];
}

function unionAudience(a: Audience, b: Audience): Audience {
  if (a === "all" || b === "all") return "all";
  const out = [...a];
  for (const seat of b) if (!out.includes(seat)) out.push(seat);
  return out;
}

export interface PileVisibility {
  cards: boolean;
  count: boolean;
}

export function pickBackFields(card: Readonly<CardRecord> | undefined, fields: readonly string[]): Record<string, Json> {
  const out: Record<string, Json> = {};
  if (!card) return out;
  for (const field of fields) {
    if (Object.hasOwn(card, field)) {
      const value = card[field];
      if (value !== undefined) out[field] = cloneData(value, "back_field");
    }
  }
  return out;
}

function visibilityHooksFor(ruleset: Ruleset, zoneId: string): readonly HookRef[] {
  const hooks = ruleset.hooks.get("visibility");
  if (!hooks || hooks.length === 0) return [];
  return hooks.filter((h) => !h.zones || h.zones.includes(zoneId));
}

function resolvePileVisibility(run: Run, ref: PileRef, viewer: Seat | null): PileVisibility {
  const zone = run.ruleset.zones.get(ref.zone)!;
  let cards = canSee(zone.cards, viewer, ref.seat);
  let count = canSee(zone.count, viewer, ref.seat);
  const hooks = visibilityHooksFor(run.ruleset, ref.zone);
  if (hooks.length === 0) return { cards, count };
  if (run.depth + 1 > run.options.budgets.depth) {
    throw run.fail(run.error("BUDGET_EXCEEDED", { budget: "depth" }));
  }
  run.depth++;
  run.readOnlyDepth++;
  try {
    for (const hook of hooks) {
      const input: Record<string, Json> = {
        zone: ref.zone,
        ...(ref.seat !== undefined ? { seat: ref.seat } : {}),
        ...(ref.key !== undefined ? { key: ref.key } : {}),
        viewer,
        defaultCards: cards,
        defaultCount: count,
      };
      const out = callHandler(run, hook, makeCtx(run, hook.plugin), input);
      if (out === null) continue;
      if (typeof out !== "object" || Array.isArray(out)) {
        throw run.fail(run.error("INVALID_ARGUMENT", { hook: hook.id, reason: "visibility_output" }));
      }
      const record = out as Record<string, Json>;
      if (Object.hasOwn(record, "cards")) {
        if (typeof record.cards !== "boolean") {
          throw run.fail(run.error("INVALID_ARGUMENT", { hook: hook.id, reason: "visibility_output" }));
        }
        cards = record.cards;
      }
      if (Object.hasOwn(record, "count")) {
        if (typeof record.count !== "boolean") {
          throw run.fail(run.error("INVALID_ARGUMENT", { hook: hook.id, reason: "visibility_output" }));
        }
        count = record.count;
      }
    }
  } finally {
    run.readOnlyDepth--;
    run.depth--;
  }
  return { cards, count };
}

function pileAudiences(run: Run, ref: PileRef): { card: Audience; known: Audience } {
  const hooks = visibilityHooksFor(run.ruleset, ref.zone);
  if (hooks.length === 0) {
    const zone = run.ruleset.zones.get(ref.zone)!;
    const card = audienceOf(zone.cards, ref.seat);
    const count = audienceOf(zone.count, ref.seat);
    return { card, known: unionAudience(card, count) };
  }
  const spec = resolvePileVisibility(run, ref, null);
  const cardSeats: Seat[] = [];
  const knownSeats: Seat[] = [];
  for (const seat of run.state.seats) {
    const vis = resolvePileVisibility(run, ref, seat);
    if (vis.cards) cardSeats.push(seat);
    if (vis.cards || vis.count) knownSeats.push(seat);
  }
  const allSeats = run.state.seats.length;
  const card: Audience = spec.cards && cardSeats.length === allSeats ? "all" : cardSeats;
  const known: Audience = (spec.cards || spec.count) && knownSeats.length === allSeats ? "all" : knownSeats;
  return { card, known };
}

function endpointBackMeta(
  run: Run,
  card: CardId,
  ref: PileRef,
): { back: Record<string, Json>; visibleTo: Audience } | null {
  const zone = run.ruleset.zones.get(ref.zone)!;
  if (!zone.backInfo || zone.backInfo === "none" || !zone.backFields || zone.backFields.length === 0) return null;
  const visibleTo = audienceOf(zone.backInfo, ref.seat);
  if (visibleTo !== "all" && visibleTo.length === 0) return null;
  return { back: pickBackFields(run.ruleset.cards.get(card), zone.backFields), visibleTo };
}

function moveBackMeta(
  run: Run,
  card: CardId,
  from: PileRef | null,
  to: PileRef,
): {
  fromBack?: Record<string, Json>;
  fromBackVisibleTo?: Audience;
  toBack?: Record<string, Json>;
  toBackVisibleTo?: Audience;
} {
  const out: {
    fromBack?: Record<string, Json>;
    fromBackVisibleTo?: Audience;
    toBack?: Record<string, Json>;
    toBackVisibleTo?: Audience;
  } = {};
  if (from) {
    const fb = endpointBackMeta(run, card, from);
    if (fb) {
      out.fromBack = fb.back;
      out.fromBackVisibleTo = fb.visibleTo;
    }
  }
  const tb = endpointBackMeta(run, card, to);
  if (tb) {
    out.toBack = tb.back;
    out.toBackVisibleTo = tb.visibleTo;
  }
  return out;
}

/**
 * Evaluates pile visibility for `project()` in view.ts. Lazily allocates a
 * single read-only `Run` only if a pile's zone has matching `"visibility"`
 * hooks; zero overhead otherwise.
 */
export function createVisibilityEvaluator(
  ruleset: Ruleset,
  state: KernelState,
  options: HostOptions = {},
): { evaluate(ref: PileRef, viewer: Seat | null): PileVisibility; close(): void } {
  let run: Run | null = null;
  return {
    evaluate(ref, viewer) {
      const hooks = visibilityHooksFor(ruleset, ref.zone);
      if (hooks.length === 0) {
        const zone = ruleset.zones.get(ref.zone)!;
        return { cards: canSee(zone.cards, viewer, ref.seat), count: canSee(zone.count, viewer, ref.seat) };
      }
      if (!run) {
        run = new Run(ruleset, state, {
          answers: [],
          expect: null,
          budgets: { ...DEFAULT_BUDGETS },
          allowOps: false,
          allowChoices: false,
          ...(options.onPluginError ? { onPluginError: options.onPluginError } : {}),
        });
      }
      try {
        return resolvePileVisibility(run, ref, viewer);
      } catch (err) {
        throw toHostError(err);
      }
    },
    close() {
      if (run) run.closed = true;
    },
  };
}

function findCard(state: KernelState, card: CardId): boolean {
  for (const pile of Object.values(state.piles)) {
    if (pile.cards.includes(card)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Choice validation
// ---------------------------------------------------------------------------

function isParamValue(value: Json): boolean {
  if (value === null || typeof value === "number" || typeof value === "boolean") return true;
  if (typeof value === "string") return isKey(value);
  if (Array.isArray(value)) return value.every((v) => !Array.isArray(v) && isParamValue(v));
  return false;
}

function normaliseChoice(run: Run, raw: unknown, index: number): PendingChoice {
  const spec = run.clone(raw, "choice_spec") as ChoiceSpec;
  const bad = (reason: string): KernelError =>
    run.error("INVALID_CHOICE_SPEC", { reason, plugin: run.currentPlugin() });
  if (spec === null || typeof spec !== "object") throw bad("shape");
  if (typeof spec.seat !== "string" || !run.state.seats.includes(spec.seat)) throw bad("seat");
  // Prompts are keys, not sentences: no free text from plugins (§A6).
  if (!isKey(spec.prompt)) throw bad("prompt");
  const params = spec.params ?? {};
  if (typeof params !== "object" || Array.isArray(params)) throw bad("params");
  for (const [key, value] of Object.entries(params)) {
    if (!isKey(key)) throw bad("param_key");
    if (!isParamValue(value)) throw bad("param_value");
  }
  if (!Array.isArray(spec.options)) throw bad("options");
  const ids = new Set<string>();
  const options = spec.options.map((opt) => {
    if (!isKey(opt?.id)) throw bad("option_id");
    if (ids.has(opt.id)) throw bad("duplicate_option");
    ids.add(opt.id);
    return { id: opt.id, enabled: opt.enabled !== false };
  });
  const { min, max } = spec;
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < min) {
    throw bad("cardinality");
  }
  if (options.filter((o) => o.enabled).length < min) throw bad("not_enough_enabled_options");
  return {
    index,
    seat: spec.seat,
    prompt: spec.prompt,
    params,
    options,
    min,
    max,
    ordered: spec.ordered === true,
  };
}

/** Returns a reason code if `answer` is not a valid answer to `choice`. */
export function answerProblem(choice: PendingChoice, answer: unknown): string | null {
  if (!Array.isArray(answer)) return "not_an_array";
  if (answer.length < choice.min || answer.length > choice.max) return "count";
  const seen = new Set<string>();
  for (const id of answer) {
    if (typeof id !== "string") return "not_a_string";
    if (seen.has(id)) return "duplicate";
    seen.add(id);
    const option = choice.options.find((o) => o.id === id);
    if (!option) return "unknown_option";
    if (!option.enabled) return "disabled_option";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Handler invocation
// ---------------------------------------------------------------------------

function callHandler(run: Run, ref: HandlerRef, ctx: Ctx, input: Json, opFrame = 0): Json {
  if (++run.callCount > run.options.budgets.calls) {
    throw run.fail(run.error("BUDGET_EXCEEDED", { budget: "calls" }));
  }
  const plugin = run.ruleset.plugins.get(ref.plugin);
  const fn =
    plugin && Object.hasOwn(plugin.handlers, ref.handler)
      ? (plugin.handlers[ref.handler] as ((c: Ctx, i: Json) => unknown) | undefined)
      : undefined;
  if (!fn) throw run.fail(run.error("UNKNOWN_HANDLER", { ...ref }));
  run.pluginStack.push(ref.plugin);
  run.frames.push(opFrame);
  let output: unknown;
  try {
    output = fn(ctx, input);
  } catch (err) {
    // Only the object the kernel recorded passes through. Anything else is
    // plugin-made: its own exception, or a kernel error or signal it forged or
    // re-wrapped. Its text is plugin-authored (§A6): it goes to the host's
    // diagnostics hook, never into the outcome a seat receives.
    if (run.abort !== null && err === run.abort) throw err;
    reportPluginError(run, { plugin: ref.plugin, handler: ref.handler, error: err });
    throw run.fail(
      run.error("HANDLER_ERROR", { plugin: ref.plugin, handler: ref.handler, reason: "threw" }),
    );
  } finally {
    run.frames.pop();
    run.pluginStack.pop();
  }
  raiseSwallowed(run, ref);
  if (output === undefined) return null;
  let copy: Json;
  try {
    copy = run.clone(output as Json, `${ref.plugin}.${ref.handler}:output`);
  } catch (err) {
    if (err === run.abort) throw err;
    if (mintedBy(run.token, err)) throw run.fail(err); // cloneDataFor's own DATA_BOUNDARY
    // Plugin code ran while the output was read (a throwing getter).
    reportPluginError(run, { plugin: ref.plugin, handler: ref.handler, error: err });
    throw run.fail(
      run.error("HANDLER_ERROR", { plugin: ref.plugin, handler: ref.handler, reason: "output_threw" }),
    );
  }
  // Reading the output ran plugin code (getters), which may have caught a signal or fault.
  raiseSwallowed(run, ref);
  return copy;
}

/** Plugin code caught a kernel signal or fault and carried on: it must unwind anyway. */
function raiseSwallowed(run: Run, ref: HandlerRef): void {
  if (run.abort === null) return;
  if (isSignal(run.abort)) {
    throw run.fail(
      run.error("HANDLER_ERROR", {
        plugin: ref.plugin,
        handler: ref.handler,
        reason: "control_signal_swallowed",
      }),
    );
  }
  throw run.abort;
}

function reportPluginError(run: Run, report: PluginErrorReport): void {
  const hook = run.options.onPluginError;
  if (!hook) return;
  try {
    hook(report);
  } catch {
    // Diagnostics must never change a result.
  }
}

function makeCtx(run: Run, plugin: string): Ctx {
  // Every capability call first re-raises a pending signal or fault, and every
  // error it raises is recorded as the run's abort, so plugin code that catches
  // a kernel error cannot carry on as if nothing happened. STALE_CONTEXT is the
  // exception: it belongs to a closed run, so it is neither minted nor recorded.
  const call = <R>(body: () => R): R => {
    if (run.closed) throw new KernelError("STALE_CONTEXT", { plugin }); // not minted: it belongs to no live run
    if (run.abort !== null) throw run.abort;
    try {
      return body();
    } catch (err) {
      throw run.fail(run.admit(plugin, err));
    }
  };
  const ctx: Ctx = {
    plugin,
    seats: () => call(() => [...run.state.seats]),
    card: (id) =>
      call(() => {
        const record = run.ruleset.cards.get(id);
        if (!record) throw run.error("UNKNOWN_CARD", { card: String(id) });
        return record; // deep-frozen registry data
      }),
    cardOwner: (id) =>
      call(() => {
        const owner = run.ruleset.cardOwners.get(id);
        if (owner === undefined) throw run.error("UNKNOWN_CARD", { card: String(id) });
        return owner;
      }),
    cardIds: () => call(() => [...run.ruleset.cardOrder]),
    pile: (rawRef) =>
      call(() => {
        const ref = normaliseRef(run, rawRef);
        const pile = getPile(run, ref);
        return pile
          ? { cards: [...pile.cards], attrs: run.clone(pile.attrs, "attrs") }
          : { cards: [], attrs: defaultAttrs(run, ref.zone) };
      }),
    store: <T>(id: string, seat?: Seat): T =>
      call(() => {
        const decl = run.ruleset.store.get(id);
        if (!decl) throw run.error("UNKNOWN_STORE", { id });
        if (decl.scope === "seat") {
          if (seat === undefined || !run.state.seats.includes(seat)) {
            throw run.error("UNKNOWN_SEAT", { id, seat: seat ?? null });
          }
          const values = run.state.store[id] as Record<string, Json>;
          return run.clone(values[seat] ?? null, "store") as T;
        }
        return run.clone(run.state.store[id] ?? null, "store") as T;
      }),
    config: <T>(): T => call(() => run.ruleset.plugins.get(plugin)!.config as T), // deep-frozen
    finished: () => call(() => run.state.status.finished),
    changes: () => call(() => run.changes),
    hasHandler: (pluginId, handler) =>
      call(() => {
        const loaded = run.ruleset.plugins.get(pluginId);
        return Boolean(loaded && Object.hasOwn(loaded.handlers, handler));
      }),
    hasOp: (name) => call(() => typeof name === "string" && run.ruleset.ops.has(name)),
    hasQuery: (id) => call(() => typeof id === "string" && run.ruleset.queries.has(id)),
    op: <T>(name: string, args?: unknown): T => call(() => runOp(run, name, args ?? null) as T),
    invoke: <T>(pluginId: string, handler: string, input?: unknown): T =>
      call(() => {
        if (run.depth + 1 > run.options.budgets.depth) {
          throw run.error("BUDGET_EXCEEDED", { budget: "depth" });
        }
        const data = run.clone(input ?? null, `invoke:${pluginId}.${handler}`) as Json;
        run.depth++;
        try {
          return callHandler(run, { plugin: pluginId, handler }, makeCtx(run, pluginId), data) as T;
        } finally {
          run.depth--;
        }
      }),
    query: <T>(id: string, input?: unknown): T =>
      call(() => {
        const decl = run.ruleset.queries.get(id);
        if (!decl) throw run.error("UNKNOWN_QUERY", { query: id });
        if (run.depth + 1 > run.options.budgets.depth) {
          throw run.error("BUDGET_EXCEEDED", { budget: "depth" });
        }
        const data = run.clone(input ?? null, `query:${id}`) as Json;
        const mods = run.ruleset.modifiers.get(id);
        run.depth++;
        run.readOnlyDepth++;
        try {
          let value = callHandler(run, decl, makeCtx(run, decl.plugin), data);
          if (mods) {
            for (const mod of mods) {
              const modInput: Json = {
                input: run.clone(data, `modifier:${mod.id}:input`),
                value,
              };
              value = callHandler(run, mod, makeCtx(run, mod.plugin), modInput);
            }
          }
          return value as T;
        } finally {
          run.readOnlyDepth--;
          run.depth--;
        }
      }),
    slot: <T>(slotId: string, input?: unknown): T =>
      call(() => {
        const res = run.ruleset.slots.get(slotId);
        if (!res) throw run.error("UNKNOWN_SLOT", { slot: slotId });
        if (res.winner.handler === null) {
          throw run.error("UNKNOWN_SLOT", { slot: slotId, reason: "no_handler" });
        }
        if (run.depth + 1 > run.options.budgets.depth) {
          throw run.error("BUDGET_EXCEEDED", { budget: "depth" });
        }
        const data = run.clone(input ?? null, `slot:${slotId}`) as Json;
        run.depth++;
        try {
          return callHandler(
            run,
            { plugin: res.winner.plugin, handler: res.winner.handler },
            makeCtx(run, res.winner.plugin),
            data,
          ) as T;
        } finally {
          run.depth--;
        }
      }),
    hook: (point: string, input?: unknown): Json[] =>
      call(() => {
        const data = run.clone(input ?? null, `hook:${point}`) as Json;
        const hooks = run.ruleset.hooks.get(point);
        if (!hooks || hooks.length === 0) return [];
        if (run.depth + 1 > run.options.budgets.depth) {
          throw run.error("BUDGET_EXCEEDED", { budget: "depth" });
        }
        run.depth++;
        try {
          const out: Json[] = [];
          for (const hook of hooks) {
            const copy = run.clone(data, `hook:${hook.id}:input`) as Json;
            out.push(callHandler(run, hook, makeCtx(run, hook.plugin), copy));
          }
          return out;
        } finally {
          run.depth--;
        }
      }),
    reduceHook: <T>(point: string, input: unknown, initial: T): T =>
      call(() => {
        const data = run.clone(input ?? null, `reduceHook:${point}:input`) as Json;
        let acc = run.clone(initial, `reduceHook:${point}:initial`) as Json;
        const hooks = run.ruleset.hooks.get(point);
        if (!hooks || hooks.length === 0) return acc as T;
        if (run.depth + 1 > run.options.budgets.depth) {
          throw run.error("BUDGET_EXCEEDED", { budget: "depth" });
        }
        run.depth++;
        try {
          for (const hook of hooks) {
            const payload: Json = {
              input: run.clone(data, `reduceHook:${hook.id}:input`),
              value: acc,
            };
            acc = callHandler(run, hook, makeCtx(run, hook.plugin), payload);
          }
          return acc as T;
        } finally {
          run.depth--;
        }
      }),
    choose: (spec) =>
      call(() => {
        if (!run.options.allowChoices || run.readOnlyDepth > 0) {
          throw run.error("CHOICE_NOT_ALLOWED", { plugin });
        }
        const index = run.choices.length;
        if (index >= run.options.budgets.decisions) {
          throw run.error("BUDGET_EXCEEDED", { budget: "decisions" });
        }
        // Frozen: plugin code that catches the suspension cannot edit the choice.
        const choice = deepFreeze(normaliseChoice(run, spec, index));
        const expected = run.options.expect?.choices[index];
        if (expected !== undefined && !dataEqualFor(expected, choice, run.token)) {
          throw run.error("NONDETERMINISM", { at: "choice", index, plugin });
        }
        const expectedEvents = run.options.expect?.eventsAtChoice?.[index];
        if (expectedEvents !== undefined && run.events.length !== expectedEvents) {
          throw run.error("NONDETERMINISM", {
            at: "choice_events",
            index,
            events: run.events.length,
            expectedEvents,
            plugin,
          });
        }
        run.choices.push(choice);
        run.eventsAtChoice.push(run.events.length);
        const answer = run.options.answers[index];
        if (answer !== undefined) {
          const problem = answerProblem(choice, answer);
          if (problem) throw run.error("INVALID_ANSWER", { index, reason: problem });
          return [...answer];
        }
        throw issue(run, new Suspend(choice));
      }),
    reject: (code, params = {}) =>
      call(() => {
        // Rule violations reach the acting seat: a key plus typed params, like
        // prompts, never free text (§A6).
        const bad = (reason: string): KernelError => run.error("INVALID_REJECT", { plugin, reason });
        if (!isKey(code)) throw bad("code");
        const data = run.clone(params, "reject_params");
        if (data === null || typeof data !== "object" || Array.isArray(data)) throw bad("params");
        for (const [key, value] of Object.entries(data)) {
          if (!isKey(key)) throw bad("param_key");
          if (!isParamValue(value)) throw bad("param_value");
        }
        throw run.violation(plugin, code, data);
      }),
  };
  return ctx;
}

function parseInsteadDecision(
  run: Run,
  hook: HookRef,
  kind: "op" | "action",
  target: string,
  raw: Json,
): InsteadDecision {
  const bad = (): KernelError =>
    run.error("INVALID_INTERCEPTOR_RESULT", { plugin: hook.plugin, handler: hook.handler, kind, target });
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw run.fail(bad());
  const rec = raw as Record<string, Json>;
  switch (rec.action) {
    case "pass":
      return { action: "pass" };
    case "modify":
      if (!Object.hasOwn(rec, "args")) throw run.fail(bad());
      return { action: "modify", args: rec.args! };
    case "replace":
      return { action: "replace", result: Object.hasOwn(rec, "result") ? rec.result! : null };
    case "cancel":
      if (kind === "action") throw run.fail(bad());
      return { action: "cancel", result: Object.hasOwn(rec, "result") ? rec.result! : null };
    default:
      throw run.fail(bad());
  }
}

/**
 * The op pipeline (§A3): `instead → before → apply → after`.
 * All interceptor stages receive `Ctx` (not `OpCtx`), so they mutate only via
 * named ops and may call `ctx.choose()`. Re-entrancy counts against
 * `budgets.depth`. `"replace"` and `"cancel"` short-circuit remaining stages.
 */
function runOp(run: Run, name: string, rawArgs: unknown): Json {
  if (!run.options.allowOps || run.readOnlyDepth > 0) {
    throw run.fail(run.error("OP_NOT_ALLOWED", { op: name, plugin: run.currentPlugin() }));
  }
  const decl = run.ruleset.ops.get(name);
  if (!decl) throw run.fail(run.error("UNKNOWN_OP", { op: name }));
  if (++run.opCount > run.options.budgets.ops) {
    throw run.fail(run.error("BUDGET_EXCEEDED", { budget: "ops" }));
  }
  if (run.depth + 1 > run.options.budgets.depth) {
    throw run.fail(run.error("BUDGET_EXCEEDED", { budget: "depth" }));
  }
  let currentArgs = run.clone(rawArgs, `op:${name}:args`) as Json;
  run.emit({ type: "op", op: name, caller: run.currentPlugin(), depth: run.depth, args: currentArgs });
  run.depth++;
  try {
    const stages = run.ruleset.interceptors.get(name);
    if (stages && stages.instead.length > 0) {
      for (const hook of stages.instead) {
        const res = callHandler(run, hook, makeCtx(run, hook.plugin), {
          op: name,
          args: run.clone(currentArgs, `interceptor:${hook.id}:args`),
        });
        const decision = parseInsteadDecision(run, hook, "op", name, res);
        if (decision.action === "modify") {
          currentArgs = decision.args;
        } else if (decision.action === "replace" || decision.action === "cancel") {
          return decision.result ?? null;
        }
      }
    }
    if (stages && stages.before.length > 0) {
      for (const hook of stages.before) {
        callHandler(run, hook, makeCtx(run, hook.plugin), {
          op: name,
          args: run.clone(currentArgs, `interceptor:${hook.id}:args`),
        });
      }
    }
    const frame = ++run.frameSeq;
    const result = callHandler(run, decl, makeOpCtx(run, decl.plugin, frame), currentArgs, frame);
    if (stages && stages.after.length > 0) {
      for (const hook of stages.after) {
        callHandler(run, hook, makeCtx(run, hook.plugin), {
          op: name,
          args: run.clone(currentArgs, `interceptor:${hook.id}:args`),
          result: run.clone(result, `interceptor:${hook.id}:result`),
        });
      }
    }
    return result;
  } finally {
    run.depth--;
  }
}

function makeOpCtx(run: Run, plugin: string, frame: number): OpCtx {
  const common = makeCtx(run, plugin);
  // Like `call` in makeCtx: every error a primitive raises is recorded as the
  // run's abort, so callHandler recognises it as the kernel's own. The one
  // exception is STALE_CONTEXT: it belongs to a closed run and cannot be
  // recorded in the current one (logged DECISION).
  const primitive = <R>(body: () => R): R => {
    if (run.closed) throw new KernelError("STALE_CONTEXT", { plugin }); // not minted: it belongs to no live run
    if (run.abort !== null) throw run.abort;
    if (run.readOnlyDepth > 0 || run.frames[run.frames.length - 1] !== frame) {
      throw run.fail(run.error("PRIMITIVE_OUTSIDE_OP", { plugin }));
    }
    try {
      return body();
    } catch (err) {
      throw run.fail(run.admit(plugin, err));
    }
  };
  // Only called inside a primitive body, whose guard records any error.
  const loadedPlugin = run.ruleset.plugins.get(plugin)!;
  const assertZoneMutateGrant = (zoneId: string, primitiveName: string): void => {
    const zone = run.ruleset.zones.get(zoneId)!;
    if (zone.plugin === plugin || loadedPlugin.trust !== "sandboxed") return;
    if (!loadedPlugin.grants.mutateZones.includes(zoneId)) {
      throw run.fail(
        run.error("OP_NOT_ALLOWED", {
          reason: "missing_grant",
          plugin,
          grant: "mutateZones",
          zone: zoneId,
          primitive: primitiveName,
        }),
      );
    }
  };
  const ref = (raw: unknown): PileRef => normaliseRef(run, raw);
  const position = (raw: unknown, where: "spawn" | "move"): "top" | "bottom" => {
    if (raw === "top" || raw === "bottom") return raw;
    throw run.fail(run.error("INVALID_ARGUMENT", { primitive: where, arg: "at" }));
  };
  const place = (pile: Pile, card: CardId, at: "top" | "bottom"): void => {
    if (at === "bottom") pile.cards.unshift(card);
    else pile.cards.push(card);
  };
  return {
    ...common,
    spawn(card, rawTo, rawAt = "top") {
      return primitive(() => {
        const to = ref(rawTo);
        assertZoneMutateGrant(to.zone, "spawn");
        const at = position(rawAt, "spawn");
        if (!run.ruleset.cards.has(card)) throw run.fail(run.error("UNKNOWN_CARD", { card }));
        if (findCard(run.state, card)) throw run.fail(run.error("DUPLICATE_CARD", { card }));
        place(ensurePile(run, to), card, at);
        const aud = pileAudiences(run, to);
        const backMeta = moveBackMeta(run, card, null, to);
        run.changes++;
        run.emit({
          type: "move",
          card,
          from: null,
          to,
          at,
          visibleTo: aud.card,
          fromKnownTo: [],
          toKnownTo: aud.known,
          ...backMeta,
        });
      });
    },
    move(card, rawFrom, rawTo, rawAt = "top") {
      return primitive(() => {
        const from = ref(rawFrom);
        const to = ref(rawTo);
        assertZoneMutateGrant(from.zone, "move");
        assertZoneMutateGrant(to.zone, "move");
        const at = position(rawAt, "move");
        const source = getPile(run, from);
        const index = source ? source.cards.indexOf(card) : -1;
        if (!source || index === -1) {
          throw run.fail(run.error("CARD_NOT_IN_PILE", { card, zone: from.zone }));
        }
        const fromAud = pileAudiences(run, from);
        source.cards.splice(index, 1);
        place(ensurePile(run, to), card, at);
        const toAud = pileAudiences(run, to);
        const backMeta = moveBackMeta(run, card, from, to);
        run.changes++;
        run.emit({
          type: "move",
          card,
          from,
          to,
          at,
          visibleTo: unionAudience(fromAud.card, toAud.card),
          fromKnownTo: fromAud.known,
          toKnownTo: toAud.known,
          ...backMeta,
        });
      });
    },
    setAttr(rawPile, name, rawValue) {
      return primitive(() => {
        const pileRef = ref(rawPile);
        const zone = run.ruleset.zones.get(pileRef.zone)!;
        if (zone.plugin !== plugin) {
          throw run.fail(
            run.error("OP_NOT_ALLOWED", { reason: "not_owner", plugin, owner: zone.plugin, zone: pileRef.zone }),
          );
        }
        const attrs = zone.attrs;
        const decl = attrs && Object.hasOwn(attrs, name) ? attrs[name] : undefined;
        if (!decl) throw run.fail(run.error("UNKNOWN_ATTR", { zone: pileRef.zone, name }));
        const value = run.clone(rawValue, "attr_value") as Json;
        if (!hasOnlyKeys(value)) {
          throw run.fail(run.error("DATA_BOUNDARY", { where: "attr_value", reason: "free_text" }));
        }
        const pile = ensurePile(run, pileRef);
        if (dataEqual(pile.attrs[name], value)) return;
        pile.attrs[name] = value;
        run.changes++;
        run.emit({
          type: "attr",
          pile: pileRef,
          name,
          value,
          visibleTo: audienceOf(decl.visibility, pileRef.seat),
        });
      });
    },
    setStore(id, rawValue, seat) {
      return primitive(() => {
        const decl = run.ruleset.store.get(id);
        if (!decl) throw run.fail(run.error("UNKNOWN_STORE", { id }));
        if (decl.plugin !== plugin) {
          throw run.fail(
            run.error("OP_NOT_ALLOWED", { reason: "not_owner", plugin, owner: decl.plugin, store: id }),
          );
        }
        const value = run.clone(rawValue, "store_value") as Json;
        if (!hasOnlyKeys(value)) {
          throw run.fail(run.error("DATA_BOUNDARY", { where: "store_value", reason: "free_text" }));
        }
        if (decl.scope === "seat") {
          if (seat === undefined || !run.state.seats.includes(seat)) {
            throw run.fail(run.error("UNKNOWN_SEAT", { id, seat: seat ?? null }));
          }
          const values = run.state.store[id] as Record<string, Json>;
          if (dataEqual(values[seat], value)) return;
          values[seat] = value;
          run.changes++;
          run.emit({ type: "store", id, seat, value, visibleTo: audienceOf(decl.visibility, seat) });
          return;
        }
        if (seat !== undefined) throw run.fail(run.error("UNKNOWN_SEAT", { id, seat }));
        if (dataEqual(run.state.store[id], value)) return;
        run.state.store[id] = value;
        run.changes++;
        run.emit({ type: "store", id, value, visibleTo: audienceOf(decl.visibility, undefined) });
      });
    },
    reveal(card, rawPile, rawAudience: Audience = "all") {
      return primitive(() => {
        const pileRef = ref(rawPile);
        assertZoneMutateGrant(pileRef.zone, "reveal");
        if (!getPile(run, pileRef)?.cards.includes(card)) {
          throw run.fail(run.error("CARD_NOT_IN_PILE", { card, zone: pileRef.zone }));
        }
        let visibleTo: Audience;
        if (rawAudience === "all") {
          visibleTo = "all";
        } else {
          const cloned = run.clone(rawAudience, "reveal_audience");
          if (!Array.isArray(cloned)) {
            throw run.fail(run.error("INVALID_ARGUMENT", { primitive: "reveal", arg: "audience" }));
          }
          const seats: Seat[] = [];
          for (const seat of cloned) {
            if (typeof seat !== "string" || !run.state.seats.includes(seat)) {
              throw run.fail(run.error("UNKNOWN_SEAT", { where: "reveal", seat: String(seat) }));
            }
            if (!seats.includes(seat)) seats.push(seat);
          }
          visibleTo = seats;
        }
        run.emit({ type: "reveal", card, pile: pileRef, visibleTo });
      });
    },
    shuffle(rawPile) {
      return primitive(() => {
        const pileRef = ref(rawPile);
        assertZoneMutateGrant(pileRef.zone, "shuffle");
        const aud = pileAudiences(run, pileRef);
        const pile = ensurePile(run, pileRef);
        const shuffled = shuffleDeterministic(pile.cards, run.state.rng);
        pile.cards = shuffled.items;
        run.state.rng = shuffled.nextState;
        run.changes++;
        run.emit({ type: "shuffle", pile: pileRef, visibleTo: aud.known });
      });
    },
    randomInt(maxExclusive) {
      return primitive(() => {
        if (!Number.isInteger(maxExclusive) || maxExclusive <= 0 || maxExclusive > 0x1_0000_0000) {
          throw run.fail(run.error("INVALID_ARGUMENT", { primitive: "randomInt", arg: "maxExclusive" }));
        }
        const step = nextInt(run.state.rng, maxExclusive);
        run.state.rng = step.nextState;
        run.changes++;
        return step.value;
      });
    },
    finish(winners, reason) {
      return primitive(() => {
        if (loadedPlugin.trust === "sandboxed" && !loadedPlugin.grants.finish) {
          throw run.fail(
            run.error("OP_NOT_ALLOWED", { reason: "missing_grant", plugin, grant: "finish", primitive: "finish" }),
          );
        }
        const list = run.clone(winners, "winners");
        if (!Array.isArray(list) || list.some((s) => typeof s !== "string" || !run.state.seats.includes(s))) {
          throw run.fail(run.error("UNKNOWN_SEAT", { where: "finish" }));
        }
        if (new Set(list).size !== list.length) {
          throw run.fail(run.error("INVALID_ARGUMENT", { primitive: "finish", arg: "winners" }));
        }
        if (!isKey(reason)) {
          throw run.fail(run.error("INVALID_ACTION", { where: "finish_reason" }));
        }
        run.state.status = { finished: true, winners: list, reason };
        run.changes++;
        run.emit({ type: "finish", winners: list, reason });
        throw run.fail(issue(run, new MatchEnded()));
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Resolver (§A5)
// ---------------------------------------------------------------------------

export interface RunStats {
  ops: number;
  decisions: number;
  calls: number;
}

export type ResolveResult =
  | {
      kind: "done";
      newState: KernelState;
      /** Each event is deep-frozen. */
      events: Frozen<KEvent>[];
      /** Each choice is deep-frozen. */
      choices: Frozen<PendingChoice>[];
      stats: RunStats;
    }
  | {
      kind: "needs";
      choice: Frozen<PendingChoice>;
      previewEvents: Frozen<KEvent>[];
      /** Working state at the suspension point. Never committed; used for provisional views. */
      previewState: KernelState;
      choices: Frozen<PendingChoice>[];
      /** `run.events.length` at the moment each choice in `choices` was reached. */
      eventsAtChoice: number[];
      stats: RunStats;
    }
  /** Pre-flight validation failure, `legalFilter` gate, or plugin `ctx.reject()` rule violation. */
  | { kind: "rejected"; error: ErrorInfo }
  /** Internal kernel/plugin execution fault (`HANDLER_ERROR`, `BUDGET_EXCEEDED`, `NONDETERMINISM`, etc.). */
  | { kind: "fault"; error: ErrorInfo };

export interface ResolveOptions {
  /** Events, choices, and per-choice event counts previewed by the previous run; the new run must reproduce them. */
  expect?: {
    events: readonly Frozen<KEvent>[];
    choices: readonly Frozen<PendingChoice>[];
    eventsAtChoice?: readonly number[];
  };
  budgets?: Partial<Budgets>;
  /**
   * Host diagnostics: called with the original exception when plugin code
   * throws anything the kernel did not raise itself (see PluginErrorReport).
   * The outcome only says which handler failed. The hook's return value and
   * any exception it raises are ignored.
   */
  onPluginError?: (report: PluginErrorReport) => void;
}

/**
 * Resolves one action plus every recorded decision, from the committed state.
 * Committed state is never touched: work happens on a copy that is returned
 * only when the whole chain is done.
 */
export function resolve(
  ruleset: Ruleset,
  committed: KernelState,
  action: Action,
  answers: readonly Answer[] = [],
  options: ResolveOptions = {},
): ResolveResult {
  if (committed.status.finished) {
    return { kind: "rejected", error: toErrorInfo(kernelError("MATCH_FINISHED")) };
  }
  let input: Action;
  try {
    input = cloneData(action, "action");
  } catch (err) {
    return { kind: "rejected", error: toErrorInfo(err) };
  }
  if (input === null || typeof input !== "object" || Array.isArray(input) || typeof input.type !== "string") {
    return { kind: "rejected", error: toErrorInfo(kernelError("INVALID_ACTION", { reason: "shape" })) };
  }
  if (typeof input.seat !== "string" || !committed.seats.includes(input.seat)) {
    return { kind: "rejected", error: toErrorInfo(kernelError("UNKNOWN_SEAT", { seat: String(input.seat) })) };
  }
  const decl = ruleset.actions.get(input.type);
  if (!decl) {
    return { kind: "rejected", error: toErrorInfo(kernelError("UNKNOWN_ACTION", { type: input.type })) };
  }

  // Enumeration runs read-only, before any interceptor or action can mutate state.
  let preflightCalls = 0;
  if (needsActionGate(ruleset, input.type)) {
    const filterRun = new Run(ruleset, committed, {
      answers: [],
      expect: null,
      budgets: { ...DEFAULT_BUDGETS, ...options.budgets },
      allowOps: false,
      allowChoices: false,
      ...(options.onPluginError ? { onPluginError: options.onPluginError } : {}),
    });
    try {
      const gate = checkLegalFilters(filterRun, input);
      preflightCalls = filterRun.callCount;
      if (!gate.ok) {
        if (options.expect) {
          return {
            kind: "fault",
            error: toErrorInfo(kernelError("NONDETERMINISM", { at: "legal_filter" })),
          };
        }
        return { kind: "rejected", error: gate.error };
      }
    } catch (err) {
      const info = toErrorInfo(err);
      return info.kind === "rule" ? { kind: "rejected", error: info } : { kind: "fault", error: info };
    } finally {
      filterRun.closed = true;
    }
  }

  const state = structuredClone(committed);
  const run = new Run(ruleset, state, {
    answers,
    expect: options.expect ?? null,
    budgets: { ...DEFAULT_BUDGETS, ...options.budgets },
    allowOps: true,
    allowChoices: true,
    ...(options.onPluginError ? { onPluginError: options.onPluginError } : {}),
  });

  // Separate read/write capabilities, one budget and one total for the resolution.
  run.callCount = preflightCalls;

  const finishRun = (): ResolveResult | null => {
    const expect = run.options.expect;
    if (expect && (run.events.length < expect.events.length || run.choices.length < expect.choices.length)) {
      return {
        kind: "fault",
        error: toErrorInfo(
          kernelError("NONDETERMINISM", {
            at: "prefix_length",
            events: run.events.length,
            expectedEvents: expect.events.length,
          }),
        ),
      };
    }
    return null;
  };

  try {
    let currentArgs: Json = input as unknown as Json;
    const stages = ruleset.actionInterceptors.get(input.type);
    let shortCircuited = false;
    if (stages && stages.instead.length > 0) {
      for (const hook of stages.instead) {
        const res = callHandler(run, hook, makeCtx(run, hook.plugin), {
          action: input.type,
          args: run.clone(currentArgs, `actionInterceptor:${hook.id}:args`),
        });
        const decision = parseInsteadDecision(run, hook, "action", input.type, res);
        if (decision.action === "modify") {
          currentArgs = decision.args;
        } else if (decision.action === "replace") {
          shortCircuited = true;
          break;
        }
      }
    }
    if (!shortCircuited) {
      if (stages && stages.before.length > 0) {
        for (const hook of stages.before) {
          callHandler(run, hook, makeCtx(run, hook.plugin), {
            action: input.type,
            args: run.clone(currentArgs, `actionInterceptor:${hook.id}:args`),
          });
        }
      }
      const result = callHandler(run, decl, makeCtx(run, decl.plugin), currentArgs);
      if (stages && stages.after.length > 0) {
        for (const hook of stages.after) {
          callHandler(run, hook, makeCtx(run, hook.plugin), {
            action: input.type,
            args: run.clone(currentArgs, `actionInterceptor:${hook.id}:args`),
            result: run.clone(result, `actionInterceptor:${hook.id}:result`),
          });
        }
      }
    }
    if (run.choices.length !== answers.length) {
      return {
        kind: "fault",
        error: toErrorInfo(
          kernelError("NONDETERMINISM", { at: "unused_answers", used: run.choices.length, given: answers.length }),
        ),
      };
    }
    const mismatch = finishRun();
    if (mismatch) return mismatch;
    state.version++;
    return {
      kind: "done",
      newState: state,
      events: run.events,
      choices: run.choices,
      stats: { ops: run.opCount, decisions: run.choices.length, calls: run.callCount },
    };
  } catch (err) {
    // A signal counts only if the kernel issued it and recorded it as this run's abort.
    const signal = issuedBy(run, err) && err === run.abort ? err : null;
    if (signal instanceof MatchEnded) {
      if (run.choices.length !== answers.length) {
        return {
          kind: "fault",
          error: toErrorInfo(
            kernelError("NONDETERMINISM", { at: "unused_answers", used: run.choices.length, given: answers.length }),
          ),
        };
      }
      const mismatch = finishRun();
      if (mismatch) return mismatch;
      state.version++;
      return {
        kind: "done",
        newState: state,
        events: run.events,
        choices: run.choices,
        stats: { ops: run.opCount, decisions: run.choices.length, calls: run.callCount },
      };
    }
    if (signal instanceof Suspend) {
      const mismatch = finishRun();
      if (mismatch) return mismatch;
      return {
        kind: "needs",
        choice: run.choices[run.choices.length - 1]!,
        previewEvents: run.events,
        previewState: state,
        choices: run.choices,
        eventsAtChoice: [...run.eventsAtChoice],
        stats: { ops: run.opCount, decisions: run.choices.length, calls: run.callCount },
      };
    }
    const info = toErrorInfo(err);
    return info.kind === "rule" ? { kind: "rejected", error: info } : { kind: "fault", error: info };
  } finally {
    run.closed = true;
  }
}

// ---------------------------------------------------------------------------
// Match creation and read-only queries
// ---------------------------------------------------------------------------

export interface MatchConfig {
  matchId: string;
  seats: Seat[];
  seed: string | number;
}

/** Host-side options for read-only queries and match creation. */
export interface HostOptions {
  onPluginError?: (report: PluginErrorReport) => void;
}

export function createMatch(
  ruleset: Ruleset,
  config: MatchConfig,
  options: HostOptions = {},
): { state: KernelState; events: Frozen<KEvent>[] } {
  if (typeof config.matchId !== "string" || config.matchId.length === 0) {
    throw kernelError("INVALID_CONFIG", { reason: "matchId" });
  }
  if (!Array.isArray(config.seats) || config.seats.length === 0) {
    throw kernelError("INVALID_CONFIG", { reason: "seats" });
  }
  const unique = new Set<string>();
  for (const seat of config.seats) {
    if (!isKey(seat) || unique.has(seat)) {
      throw kernelError("INVALID_CONFIG", { reason: "seat_id" });
    }
    unique.add(seat);
  }
  if (typeof config.seed !== "string" && !(typeof config.seed === "number" && Number.isFinite(config.seed))) {
    throw kernelError("INVALID_CONFIG", { reason: "seed" });
  }

  const store: Record<string, Json> = {};
  for (const [id, decl] of ruleset.store) {
    if (decl.scope === "seat") {
      const values: Record<string, Json> = {};
      for (const seat of config.seats) values[seat] = cloneData(decl.initial, "store_initial");
      store[id] = values;
    } else {
      store[id] = cloneData(decl.initial, "store_initial");
    }
  }

  const state: KernelState = {
    matchId: config.matchId,
    seats: [...config.seats],
    rng: seedToState(config.seed),
    version: 0,
    eventSeq: 1,
    piles: {},
    store,
    status: { finished: false, winners: [], reason: null },
  };

  const run = new Run(ruleset, state, {
    answers: [],
    expect: null,
    budgets: { ...DEFAULT_BUDGETS },
    allowOps: true,
    allowChoices: false,
    ...(options.onPluginError ? { onPluginError: options.onPluginError } : {}),
  });
  try {
    for (const ref of ruleset.setup) callHandler(run, ref, makeCtx(run, ref.plugin), null);
  } catch (err) {
    // The host may show this error: it gets a sanitised copy, never the plugin's object.
    if (!(issuedBy(run, err) && err === run.abort && err instanceof MatchEnded)) throw toHostError(err);
  } finally {
    run.closed = true;
  }
  return { state, events: run.events };
}

function collectRawLegal(run: Run, seat: Seat): Json[] {
  const actions: Json[] = [];
  for (const ref of run.ruleset.legal) {
    const out = callHandler(run, ref, makeCtx(run, ref.plugin), { seat });
    if (!Array.isArray(out)) {
      throw run.fail(run.error("INVALID_ARGUMENT", { plugin: ref.plugin, handler: ref.handler, reason: "legal_output" }));
    }
    if (!hasOnlyKeys(out)) {
      throw run.fail(run.error("DATA_BOUNDARY", { where: "legal_output", reason: "free_text" }));
    }
    actions.push(...out);
  }
  return actions;
}

/**
 * Runs every plugin's `legal` handler read-only in plugin load order, then
 * pipes candidate actions through the `"legalFilter"` hook point. No op or
 * choice is allowed inside.
 */
export function legalActions(
  ruleset: Ruleset,
  state: KernelState,
  seat: Seat,
  options: HostOptions = {},
): Json[] {
  if (state.status.finished || !state.seats.includes(seat)) return [];
  const run = new Run(ruleset, state, {
    answers: [],
    expect: null,
    budgets: { ...DEFAULT_BUDGETS },
    allowOps: false,
    allowChoices: false,
    ...(options.onPluginError ? { onPluginError: options.onPluginError } : {}),
  });
  try {
    return applyLegalFilters(run, seat, collectRawLegal(run, seat));
  } catch (err) {
    // The host may show this error: it gets a sanitised copy, never the plugin's object.
    throw toHostError(err);
  } finally {
    run.closed = true;
  }
}

function applyLegalFilters(
  run: Run,
  seat: Seat,
  initial: Json[],
  onStage?: (before: Json[], after: Json[]) => void,
): Json[] {
  let actions = initial;
  const filters = run.ruleset.hooks.get("legalFilter");
  if (!filters || filters.length === 0) return actions;
  for (const hook of filters) {
    const out = callHandler(run, hook, makeCtx(run, hook.plugin), {
      seat,
      actions: run.clone(actions, `legalFilter:${hook.id}:input`),
    });
    if (
      out === null ||
      typeof out !== "object" ||
      Array.isArray(out) ||
      !Array.isArray((out as Record<string, Json>).actions)
    ) {
      throw run.fail(run.error("INVALID_ARGUMENT", { hook: hook.id, reason: "legalFilter_output" }));
    }
    const nextActions = (out as { actions: Json[] }).actions;
    if (!hasOnlyKeys(nextActions)) {
      throw run.fail(run.error("DATA_BOUNDARY", { where: "legalFilter_output", reason: "free_text" }));
    }
    onStage?.(actions, nextActions);
    actions = nextActions;
  }
  return actions;
}

function matchesSubset(input: Record<string, Json>, candidate: Json): boolean {
  if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) return false;
  const rec = candidate as Record<string, Json>;
  for (const [k, v] of Object.entries(input)) {
    if (!Object.hasOwn(rec, k) || !dataEqual(rec[k], v)) return false;
  }
  return true;
}

function needsActionGate(ruleset: Ruleset, type: string): boolean {
  return !!ruleset.hooks.get("legalFilter")?.length || !ruleset.actionValidators.has(type);
}

/**
 * Filters only see plugin output. When they remove candidates, require the
 * submitted fields to identify a surviving variant, not just its action type.
 * Validators may accept shortened actions (e.g. draw without computed age).
 */
function checkLegalFilters(
  run: Run,
  input: Action,
): { ok: true; exact: boolean } | { ok: false; error: ErrorInfo } {
  const raw = collectRawLegal(run, input.seat);
  let restricted = false;
  // Only a restoration of the same offer clears a conflicting removal.
  // Keep identities matching this request, not entire intermediate lists.
  const removedMatches = new Set<string>();
  const filtered = applyLegalFilters(run, input.seat, raw, (before, after) => {
    const keys = new Set(after.map(canonicalJson));
    if (removedMatches.size) {
      for (const key of keys) removedMatches.delete(key);
    }
    for (const candidate of before) {
      const key = canonicalJson(candidate);
      if (keys.has(key)) continue;
      restricted = true;
      if (matchesSubset(input, candidate)) removedMatches.add(key);
    }
  });
  const requestKey = canonicalJson(input);
  if (filtered.some((candidate) => canonicalJson(candidate) === requestKey)) return { ok: true, exact: true };
  if (removedMatches.size > 0 || (restricted && !filtered.some((candidate) => matchesSubset(input, candidate)))) {
    return { ok: false, error: toErrorInfo(kernelError("INVALID_ACTION", { reason: "gated_by_legal_filter" })) };
  }
  // Actions without a validator are default-deny unless exact-matched in filtered legalActions.
  if (!run.ruleset.actionValidators.has(input.type)) {
    return { ok: false, error: toErrorInfo(kernelError("INVALID_ACTION", { reason: "not_legal" })) };
  }
  return { ok: true, exact: false };
}

/**
 * Read-only validation for client confirm (§A5): never mutates state and never
 * reveals draws or outcomes.
 *
 * - Runs read-only `validate` handlers on `instead` action interceptors first
 *   (honouring `modify` and `replace`; `cancel` is disallowed on actions).
 * - If not short-circuited, runs the action's declared `validate` handler; if
 *   an unvalidated `instead` interceptor is registered on the action and the
 *   base validator rejects, checks exact membership in `legalActions` so
 *   expansion variants (e.g. `fromExtVault`) stay consistent with `submit`.
 * - Actions without a `validate` handler require exact equality (`dataEqual`)
 *   against `legalActions` (never allowing omitted required fields).
 * - When `"legalFilter"` hooks exist, passes the full candidate list so
 *   sibling-dependent gates (e.g. mandatory `showcase`) evaluate accurately.
 */
export function validateActionInState(
  ruleset: Ruleset,
  state: KernelState,
  action: Action,
  options: HostOptions = {},
): { ok: true } | { ok: false; error: ErrorInfo } {
  if (state.status.finished) {
    return { ok: false, error: toErrorInfo(kernelError("MATCH_FINISHED")) };
  }
  let input: Action;
  try {
    input = cloneData(action, "action");
  } catch (err) {
    return { ok: false, error: toErrorInfo(err) };
  }
  if (input === null || typeof input !== "object" || Array.isArray(input) || typeof input.type !== "string") {
    return { ok: false, error: toErrorInfo(kernelError("INVALID_ACTION", { reason: "shape" })) };
  }
  if (typeof input.seat !== "string" || !state.seats.includes(input.seat)) {
    return { ok: false, error: toErrorInfo(kernelError("UNKNOWN_SEAT", { seat: String(input.seat) })) };
  }
  if (!ruleset.actions.has(input.type)) {
    return { ok: false, error: toErrorInfo(kernelError("UNKNOWN_ACTION", { type: input.type })) };
  }

  const run = new Run(ruleset, state, {
    answers: [],
    expect: null,
    budgets: { ...DEFAULT_BUDGETS },
    allowOps: false,
    allowChoices: false,
    ...(options.onPluginError ? { onPluginError: options.onPluginError } : {}),
  });

  try {
    // Check `"legalFilter"` first so validateAction() and resolve() always agree on gate precedence.
    const validator = ruleset.actionValidators.get(input.type);
    const gate = needsActionGate(ruleset, input.type) ? checkLegalFilters(run, input) : null;
    if (gate && !gate.ok) return gate;

    let currentArgs: Json = input as unknown as Json;
    const stages = ruleset.actionInterceptors.get(input.type);
    let shortCircuited = false;
    let hasUnvalidatedInstead = false;
    if (stages && stages.instead.length > 0) {
      for (const hook of stages.instead) {
        if (!hook.validate) {
          hasUnvalidatedInstead = true;
          continue;
        }
        const res = callHandler(run, { plugin: hook.plugin, handler: hook.validate }, makeCtx(run, hook.plugin), {
          action: input.type,
          args: run.clone(currentArgs, `actionInterceptorValidate:${hook.id}:args`),
        });
        const decision = parseInsteadDecision(run, hook, "action", input.type, res);
        if (decision.action === "modify") {
          currentArgs = decision.args;
        } else if (decision.action === "replace") {
          shortCircuited = true;
          break;
        }
      }
    }

    if (shortCircuited) return { ok: true };

    if (validator) {
      try {
        callHandler(run, validator, makeCtx(run, validator.plugin), currentArgs);
      } catch (err) {
        const info = toErrorInfo(err);
        if (hasUnvalidatedInstead && info.kind === "rule") {
          // A rule rejection has already aborted this Run. Reuse an existing
          // enumeration, or run the fallback on a fresh read-only context.
          if (gate ? gate.exact : legalActions(ruleset, state, input.seat, options).some((a) => dataEqual(a, input))) {
            return { ok: true };
          }
        }
        return { ok: false, error: info };
      }
      return { ok: true };
    }

    // No explicit validator: require exact match against filtered legalActions (never allow omitted required fields).
    if (!gate?.exact) {
      return { ok: false, error: toErrorInfo(kernelError("INVALID_ACTION", { reason: "not_legal" })) };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: toErrorInfo(err) };
  } finally {
    run.closed = true;
  }
}
