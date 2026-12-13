import { invalidConfig, skipsAbsentPlugins, type ParsedLayer } from "./config.js";
import { deepFreeze, ID_PATTERN, type Frozen, type Json } from "./data.js";
import { kernelError, type KernelError } from "./errors.js";
import type { InterceptorStage, Manifest } from "./types.js";

/**
 * Conflicts between plugins (§A4), resolved once at match creation from
 * manifests and config, never mid-game.
 *
 * - Rule slots are exclusive. One plugin defines a slot; others may override
 *   it. One override wins on its own; two or more fail with RULE_CONFLICT
 *   unless config `conflicts.rules` names the winner (any contender, or the
 *   definer to keep its implementation).
 * - Additive points (hooks, op interceptors, action interceptors, query
 *   modifiers) are ordered per point: entries listed in `conflicts.order` run
 *   first in list order; the rest follow in plugins-array order, then manifest
 *   order.
 * - A preset may name plugins this match does not load (or optional entries
 *   skipped because their target plugin is absent); those entries are skipped
 *   (`skipsAbsentPlugins`). The match layer may not.
 */

export interface SlotResolution {
  /** The plugin whose manifest defines the slot. */
  definer: string;
  /** The implementation that runs. `handler` is null when the definer implements the slot inline. */
  winner: { plugin: string; handler: string | null };
  /** Plugins that override the slot, in plugins-array order. */
  contenders: string[];
}

export interface HookRef {
  id: string;
  plugin: string;
  handler: string;
  /** Optional zone filter (for `point: "visibility"` hooks). */
  zones?: readonly string[];
  /** Optional read-only validator handler (for `stage: "instead"` action interceptors). */
  validate?: string;
}

export interface InterceptorStages {
  instead: HookRef[];
  before: HookRef[];
  after: HookRef[];
}

export interface Resolution {
  slots: ReadonlyMap<string, Frozen<SlotResolution>>;
  /** Point id → its hooks in run order. */
  hooks: ReadonlyMap<string, Frozen<HookRef[]>>;
  /** Op id → its active interceptors per stage, in run order. */
  interceptors: ReadonlyMap<string, Frozen<InterceptorStages>>;
  /** Action id → its active interceptors per stage, in run order. */
  actionInterceptors: ReadonlyMap<string, Frozen<InterceptorStages>>;
  /** Query id → its active modifiers in run order. */
  modifiers: ReadonlyMap<string, Frozen<HookRef[]>>;
}

type OrderableKind = "hook" | "op" | "action" | "query";

interface OrderableDeclared extends HookRef {
  kind: OrderableKind;
  point: string;
  target?: string;
  stage?: InterceptorStage;
  optional?: boolean;
}

const STAGES: ReadonlySet<string> = new Set<InterceptorStage>(["instead", "before", "after"]);
const RESERVED_HOOK_PREFIXES = ["op:", "action:", "query:"];

const SLOT_FIELDS: ReadonlySet<string> = new Set(["id", "handler"]);
const OVERRIDE_FIELDS: ReadonlySet<string> = new Set(["slot", "handler"]);
const HOOK_FIELDS: ReadonlySet<string> = new Set(["id", "point", "handler", "zones"]);
const INTERCEPTOR_FIELDS: ReadonlySet<string> = new Set(["id", "op", "stage", "handler", "optional"]);
const ACTION_INTERCEPTOR_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "action",
  "stage",
  "handler",
  "validate",
  "optional",
]);
const MODIFIER_FIELDS: ReadonlySet<string> = new Set(["id", "query", "handler", "optional"]);

function checkSubKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  field: string,
  fail: (params: Record<string, Json>) => KernelError,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw fail({ reason: "invalid_manifest", field, key });
  }
}

/** What the loader collects from every manifest before resolving. */
export class ConflictDeclarations {
  private readonly definitions = new Map<string, { plugin: string; handler: string | null }>();
  private readonly overrides = new Map<string, Array<{ plugin: string; handler: string }>>();
  private readonly declaredIds = new Set<string>();
  private readonly pendingOrderables: OrderableDeclared[] = [];
  private readonly activeOrderables = new Map<string, OrderableDeclared>();
  private readonly skippedOptionalIds = new Set<string>();

  /**
   * Records one manifest's slots, overrides, hooks, interceptors and modifiers.
   * `needHandler` throws a load error when the bundle lacks a named handler.
   */
  declare(pluginId: string, manifest: Manifest, needHandler: (name: string | undefined, where: string) => void): void {
    const fail = (params: Record<string, Json>): KernelError =>
      kernelError("PLUGIN_LOAD", { plugin: pluginId, ...params });

    for (const decl of listField(manifest.slots, "slots", fail)) {
      checkSubKeys(decl, SLOT_FIELDS, "slots", fail);
      const id = decl.id;
      if (typeof id !== "string" || !ID_PATTERN.test(id)) throw fail({ reason: "invalid_slot_id" });
      if (decl.handler !== undefined && typeof decl.handler !== "string") {
        throw fail({ reason: "invalid_manifest", field: "slots" });
      }
      const holder = this.definitions.get(id);
      if (holder) throw fail({ reason: "duplicate_slot", slot: id, holder: holder.plugin });
      needHandler(decl.handler as string | undefined, `slot:${id}`);
      this.definitions.set(id, { plugin: pluginId, handler: (decl.handler as string | undefined) ?? null });
    }

    for (const decl of listField(manifest.overrides, "overrides", fail)) {
      checkSubKeys(decl, OVERRIDE_FIELDS, "overrides", fail);
      const slot = decl.slot;
      if (typeof slot !== "string" || !ID_PATTERN.test(slot)) throw fail({ reason: "invalid_override_slot" });
      if (typeof decl.handler !== "string") throw fail({ reason: "invalid_manifest", field: "overrides" });
      const list = this.overrides.get(slot) ?? [];
      if (list.some((o) => o.plugin === pluginId)) throw fail({ reason: "duplicate_override", slot });
      needHandler(decl.handler, `override:${slot}`);
      list.push({ plugin: pluginId, handler: decl.handler });
      this.overrides.set(slot, list);
    }

    const checkId = (id: unknown, invalidReason: string, prefixReason: string, dupReason: string, param: string): string => {
      if (typeof id !== "string" || !ID_PATTERN.test(id)) throw fail({ reason: invalidReason });
      // `<plugin id>.<name>`: an order list in config then says whose entry it is.
      if (!id.startsWith(`${pluginId}.`) || id.length === pluginId.length + 1) {
        throw fail({ reason: prefixReason, [param]: id });
      }
      if (this.declaredIds.has(id)) throw fail({ reason: dupReason, [param]: id });
      this.declaredIds.add(id);
      return id;
    };

    for (const decl of listField(manifest.hooks, "hooks", fail)) {
      checkSubKeys(decl, HOOK_FIELDS, "hooks", fail);
      const id = checkId(decl.id, "invalid_hook_id", "hook_id_prefix", "duplicate_hook", "hook");
      const { point, handler, zones } = decl;
      if (
        typeof point !== "string" ||
        !ID_PATTERN.test(point) ||
        RESERVED_HOOK_PREFIXES.some((prefix) => point.startsWith(prefix))
      ) {
        throw fail({ reason: "invalid_hook_point", hook: id });
      }
      if (typeof handler !== "string") throw fail({ reason: "invalid_manifest", field: "hooks" });
      let scopedZones: string[] | undefined;
      if (zones !== undefined) {
        if (
          point !== "visibility" ||
          !Array.isArray(zones) ||
          zones.length === 0 ||
          zones.some((z) => typeof z !== "string" || !ID_PATTERN.test(z))
        ) {
          throw fail({ reason: "invalid_manifest", field: "hooks" });
        }
        scopedZones = [...new Set(zones as string[])];
      }
      needHandler(handler, `hook:${id}`);
      this.pendingOrderables.push({
        kind: "hook",
        id,
        point,
        plugin: pluginId,
        handler,
        ...(scopedZones ? { zones: scopedZones } : {}),
      });
    }

    for (const decl of listField(manifest.interceptors, "interceptors", fail)) {
      checkSubKeys(decl, INTERCEPTOR_FIELDS, "interceptors", fail);
      const id = checkId(
        decl.id,
        "invalid_interceptor_id",
        "interceptor_id_prefix",
        "duplicate_interceptor",
        "interceptor",
      );
      const { op, stage, handler, optional } = decl;
      if (typeof op !== "string" || !ID_PATTERN.test(op)) throw fail({ reason: "invalid_interceptor_op", interceptor: id });
      if (typeof stage !== "string" || !STAGES.has(stage)) {
        throw fail({ reason: "invalid_interceptor_stage", interceptor: id });
      }
      if (typeof handler !== "string") throw fail({ reason: "invalid_manifest", field: "interceptors" });
      if (optional !== undefined && typeof optional !== "boolean") {
        throw fail({ reason: "invalid_manifest", field: "interceptors" });
      }
      needHandler(handler, `interceptor:${id}`);
      this.pendingOrderables.push({
        kind: "op",
        id,
        point: `op:${op}:${stage}`,
        target: op,
        stage: stage as InterceptorStage,
        plugin: pluginId,
        handler,
        optional: optional === true,
      });
    }

    for (const decl of listField(manifest.actionInterceptors, "actionInterceptors", fail)) {
      checkSubKeys(decl, ACTION_INTERCEPTOR_FIELDS, "actionInterceptors", fail);
      const id = checkId(
        decl.id,
        "invalid_action_interceptor_id",
        "action_interceptor_id_prefix",
        "duplicate_action_interceptor",
        "interceptor",
      );
      const { action, stage, handler, validate, optional } = decl;
      if (typeof action !== "string" || !ID_PATTERN.test(action)) {
        throw fail({ reason: "invalid_action_interceptor_action", interceptor: id });
      }
      if (typeof stage !== "string" || !STAGES.has(stage)) {
        throw fail({ reason: "invalid_action_interceptor_stage", interceptor: id });
      }
      if (typeof handler !== "string") throw fail({ reason: "invalid_manifest", field: "actionInterceptors" });
      if (validate !== undefined) {
        if (stage !== "instead" || typeof validate !== "string") {
          throw fail({ reason: "invalid_manifest", field: "actionInterceptors" });
        }
        needHandler(validate, `actionInterceptorValidate:${id}`);
      }
      if (optional !== undefined && typeof optional !== "boolean") {
        throw fail({ reason: "invalid_manifest", field: "actionInterceptors" });
      }
      needHandler(handler, `actionInterceptor:${id}`);
      this.pendingOrderables.push({
        kind: "action",
        id,
        point: `action:${action}:${stage}`,
        target: action,
        stage: stage as InterceptorStage,
        plugin: pluginId,
        handler,
        ...(validate !== undefined ? { validate } : {}),
        optional: optional === true,
      });
    }

    for (const decl of listField(manifest.modifiers, "modifiers", fail)) {
      checkSubKeys(decl, MODIFIER_FIELDS, "modifiers", fail);
      const id = checkId(decl.id, "invalid_modifier_id", "modifier_id_prefix", "duplicate_modifier", "modifier");
      const { query, handler, optional } = decl;
      if (typeof query !== "string" || !ID_PATTERN.test(query)) {
        throw fail({ reason: "invalid_modifier_query", modifier: id });
      }
      if (typeof handler !== "string") throw fail({ reason: "invalid_manifest", field: "modifiers" });
      if (optional !== undefined && typeof optional !== "boolean") {
        throw fail({ reason: "invalid_manifest", field: "modifiers" });
      }
      needHandler(handler, `modifier:${id}`);
      this.pendingOrderables.push({
        kind: "query",
        id,
        point: `query:${query}`,
        target: query,
        plugin: pluginId,
        handler,
        optional: optional === true,
      });
    }
  }

  /**
   * After every manifest: checks override targets and resolves interceptor /
   * modifier targets (skipping `optional: true` declarations whose target op,
   * action or query belongs to an unloaded plugin).
   */
  checkTargets(
    ops: ReadonlyMap<string, unknown>,
    actions: ReadonlyMap<string, unknown>,
    queries: ReadonlyMap<string, unknown>,
    zones: ReadonlyMap<string, unknown>,
  ): void {
    for (const [slot, list] of this.overrides) {
      const definition = this.definitions.get(slot);
      for (const o of list) {
        if (!definition) throw kernelError("PLUGIN_LOAD", { reason: "unknown_slot", plugin: o.plugin, slot });
        if (definition.plugin === o.plugin) {
          throw kernelError("PLUGIN_LOAD", { reason: "override_own_slot", plugin: o.plugin, slot });
        }
      }
    }

    for (const entry of this.pendingOrderables) {
      if (entry.kind === "hook") {
        if (entry.zones) {
          for (const zoneId of entry.zones) {
            if (!zones.has(zoneId)) {
              throw kernelError("PLUGIN_LOAD", {
                reason: "unknown_zone",
                plugin: entry.plugin,
                zone: zoneId,
                hook: entry.id,
              });
            }
          }
        }
        this.activeOrderables.set(entry.id, entry);
        continue;
      }
      const exists =
        entry.kind === "op"
          ? ops.has(entry.target!)
          : entry.kind === "action"
            ? actions.has(entry.target!)
            : queries.has(entry.target!);
      if (exists) {
        this.activeOrderables.set(entry.id, entry);
      } else if (entry.optional) {
        this.skippedOptionalIds.add(entry.id);
      } else if (entry.kind === "op") {
        throw kernelError("PLUGIN_LOAD", {
          reason: "unknown_op",
          plugin: entry.plugin,
          op: entry.target!,
          interceptor: entry.id,
        });
      } else if (entry.kind === "action") {
        throw kernelError("PLUGIN_LOAD", {
          reason: "unknown_action",
          plugin: entry.plugin,
          action: entry.target!,
          interceptor: entry.id,
        });
      } else {
        throw kernelError("PLUGIN_LOAD", {
          reason: "unknown_query",
          plugin: entry.plugin,
          query: entry.target!,
          modifier: entry.id,
        });
      }
    }
  }

  private isSkippedInPreset(id: string, plugins: ReadonlySet<string>): boolean {
    return !ownedByLoaded(id, plugins) || this.skippedOptionalIds.has(id);
  }

  /**
   * Checks every plugin, slot and orderable entry a layer's `conflicts` names.
   * In a preset, entries naming an unloaded plugin (or a skipped optional
   * interceptor/modifier) are skipped (an order list left empty by that is
   * skipped whole); everything else is checked.
   */
  checkLayer(layer: ParsedLayer, plugins: ReadonlySet<string>): void {
    const fail = (path: string, reason: string, extra: Record<string, Json> = {}): KernelError =>
      invalidConfig({ layer: layer.name, path, reason, ...extra });
    const lenient = skipsAbsentPlugins(layer);

    for (const [slot, winner] of Object.entries(layer.rules)) {
      const path = `conflicts.rules.${slot}`;
      if (!plugins.has(winner)) {
        if (lenient) continue;
        throw fail(path, "unknown_plugin", { plugin: winner });
      }
      const definition = this.definitions.get(slot);
      if (!definition) throw fail(path, "unknown_slot", { slot });
      const contender = (this.overrides.get(slot) ?? []).some((o) => o.plugin === winner);
      if (definition.plugin !== winner && !contender) throw fail(path, "not_a_contender", { plugin: winner, slot });
    }

    for (const [point, list] of Object.entries(layer.order)) {
      if (lenient && list.length > 0 && list.every((id) => this.isSkippedInPreset(id, plugins))) continue;
      const declared = [...this.activeOrderables.values()].some((h) => h.point === point);
      if (!declared) throw fail(`conflicts.order.${point}`, "unknown_point", { point });
      list.forEach((id, i) => {
        if (lenient && this.isSkippedInPreset(id, plugins)) return;
        const path = `conflicts.order.${point}.${i}`;
        const entry = this.activeOrderables.get(id);
        if (!entry) throw fail(path, ownedByLoaded(id, plugins) ? "unknown_hook" : "unknown_plugin", { hook: id });
        if (entry.point !== point) throw fail(path, "wrong_point", { hook: id, point });
      });
    }
  }

  /**
   * Resolves slot winners and additive ordering. Layers are applied in order;
   * a later one wins per slot and per point. Preset entries for unloaded
   * plugins or skipped optional declarations are dropped first.
   */
  resolve(layers: readonly ParsedLayer[], plugins: ReadonlySet<string>): Resolution {
    // Maps, not objects: a config key such as "__proto__" stays a plain key.
    const rules = new Map<string, string>();
    const order = new Map<string, string[]>();
    for (const layer of layers) {
      const lenient = skipsAbsentPlugins(layer);
      for (const [slot, winner] of Object.entries(layer.rules)) {
        if (!lenient || plugins.has(winner)) rules.set(slot, winner);
      }
      for (const [point, list] of Object.entries(layer.order)) {
        const kept = lenient ? list.filter((id) => !this.isSkippedInPreset(id, plugins)) : list;
        if (!lenient || list.length === 0 || kept.length > 0) order.set(point, kept);
      }
    }

    const slots = new Map<string, Frozen<SlotResolution>>();
    for (const [slot, definition] of this.definitions) {
      const overrides = this.overrides.get(slot) ?? [];
      const chosen = rules.get(slot);
      let winner: SlotResolution["winner"];
      if (chosen !== undefined) {
        winner = chosen === definition.plugin ? definition : overrides.find((o) => o.plugin === chosen)!;
      } else if (overrides.length === 0) {
        winner = definition;
      } else if (overrides.length === 1) {
        winner = overrides[0]!;
      } else {
        throw kernelError("RULE_CONFLICT", { slot, contenders: overrides.map((o) => o.plugin) });
      }
      slots.set(
        slot,
        deepFreeze({
          definer: definition.plugin,
          winner: { plugin: winner.plugin, handler: winner.handler },
          contenders: overrides.map((o) => o.plugin),
        }),
      );
    }

    const byPoint = new Map<string, OrderableDeclared[]>();
    for (const entry of this.activeOrderables.values()) {
      const list = byPoint.get(entry.point) ?? [];
      list.push(entry);
      byPoint.set(entry.point, list);
    }

    const hooks = new Map<string, Frozen<HookRef[]>>();
    const opBuckets = new Map<string, InterceptorStages>();
    const actionBuckets = new Map<string, InterceptorStages>();
    const modifiers = new Map<string, Frozen<HookRef[]>>();

    for (const [point, declared] of byPoint) {
      const listed = (order.get(point) ?? []).map((id) => this.activeOrderables.get(id)!);
      const rest = declared.filter((h) => !listed.includes(h));
      const ordered = [...listed, ...rest];
      const refs: HookRef[] = ordered.map((h) => ({
        id: h.id,
        plugin: h.plugin,
        handler: h.handler,
        ...(h.zones ? { zones: [...h.zones] } : {}),
        ...(h.validate !== undefined ? { validate: h.validate } : {}),
      }));
      const sample = declared[0]!;
      if (sample.kind === "hook") {
        hooks.set(point, deepFreeze(refs));
      } else if (sample.kind === "op") {
        const bucket = opBuckets.get(sample.target!) ?? { instead: [], before: [], after: [] };
        bucket[sample.stage!] = refs;
        opBuckets.set(sample.target!, bucket);
      } else if (sample.kind === "action") {
        const bucket = actionBuckets.get(sample.target!) ?? { instead: [], before: [], after: [] };
        bucket[sample.stage!] = refs;
        actionBuckets.set(sample.target!, bucket);
      } else {
        modifiers.set(sample.target!, deepFreeze(refs));
      }
    }

    const interceptors = new Map<string, Frozen<InterceptorStages>>();
    for (const [op, stages] of opBuckets) interceptors.set(op, deepFreeze(stages));

    const actionInterceptors = new Map<string, Frozen<InterceptorStages>>();
    for (const [action, stages] of actionBuckets) actionInterceptors.set(action, deepFreeze(stages));

    return { slots, hooks, interceptors, actionInterceptors, modifiers };
  }
}

/**
 * Whether the `<plugin>` prefix before the first dot of a hook id names a
 * loaded plugin. Plugin ids contain no dots (`PLUGIN_ID_PATTERN`), so every
 * `<plugin>.<name>` hook id maps to a single plugin id unambiguously.
 */
function ownedByLoaded(id: string, plugins: ReadonlySet<string>): boolean {
  const dot = id.indexOf(".");
  return dot > 0 && plugins.has(id.slice(0, dot));
}

/** A manifest list field as plain objects; anything else is a load error naming the field. */
function listField(
  value: unknown,
  field: string,
  fail: (params: Record<string, Json>) => KernelError,
): Array<Record<string, unknown>> {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw fail({ reason: "invalid_manifest", field });
  for (const item of value) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw fail({ reason: "invalid_manifest", field });
    }
  }
  return value as Array<Record<string, unknown>>;
}
