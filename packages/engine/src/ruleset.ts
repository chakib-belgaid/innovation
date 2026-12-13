import {
  compileSchema,
  invalidConfig,
  isSchemaProblem,
  mergeConfig,
  parseLayer,
  skipsAbsentPlugins,
  validate,
  type ParsedLayer,
  type RulesetLayers,
  type SchemaNode,
} from "./config.js";
import { ConflictDeclarations, type HookRef, type InterceptorStages, type SlotResolution } from "./conflicts.js";
import { cloneData, deepFreeze, hasOnlyKeys, hashData, ID_PATTERN, PLUGIN_ID_PATTERN, type Frozen, type Json } from "./data.js";
import { kernelError, type KernelError } from "./errors.js";
import type {
  CardRecord,
  HandlerFn,
  LoadOptions,
  Manifest,
  NormalizedPluginGrants,
  PluginBundle,
  PluginTrust,
  StoreDecl,
  Visibility,
  ZoneDecl,
} from "./types.js";

export const KERNEL_API_VERSION = "0.1.0";

export interface HandlerRef {
  plugin: string;
  handler: string;
}

export interface LoadedPlugin {
  id: string;
  version: string;
  manifest: Manifest;
  handlers: Readonly<Record<string, HandlerFn>>;
  /** Merged config (defaults ← preset ← match), validated and deep-frozen. What `ctx.config()` returns. */
  config: Json;
  /** The plugin's config schema as shipped, deep-frozen; null when it has none. */
  configSchema: Json | null;
  /** Optional content hash of the bundle's handler code, folded into `ruleset.hash`. */
  codeHash: string | null;
  /** Host-supplied trust tier, folded into `ruleset.hash`. */
  trust: PluginTrust;
  /** Canonical target-scoped grants, folded into `ruleset.hash`. */
  grants: NormalizedPluginGrants;
}

/** Everything resolved once at match creation from the enabled plugins (§A4). */
export interface Ruleset {
  plugins: ReadonlyMap<string, LoadedPlugin>;
  pluginOrder: readonly string[];
  zones: ReadonlyMap<string, ZoneDecl & { plugin: string }>;
  store: ReadonlyMap<string, StoreDecl & { plugin: string }>;
  ops: ReadonlyMap<string, HandlerRef>;
  actions: ReadonlyMap<string, HandlerRef>;
  actionValidators: ReadonlyMap<string, HandlerRef>;
  queries: ReadonlyMap<string, HandlerRef>;
  setup: readonly HandlerRef[];
  legal: readonly HandlerRef[];
  cards: ReadonlyMap<string, Readonly<CardRecord>>;
  cardOwners: ReadonlyMap<string, string>;
  cardOrder: readonly string[];
  /** Rule slot id → its definer, override contenders and the resolved winner. */
  slots: ReadonlyMap<string, Frozen<SlotResolution>>;
  /** Additive point id → its hooks in run order. */
  hooks: ReadonlyMap<string, Frozen<HookRef[]>>;
  /** Op id → its active interceptors per stage, in run order. */
  interceptors: ReadonlyMap<string, Frozen<InterceptorStages>>;
  /** Action id → its active interceptors per stage, in run order. */
  actionInterceptors: ReadonlyMap<string, Frozen<InterceptorStages>>;
  /** Query id → its active modifiers in run order. */
  modifiers: ReadonlyMap<string, Frozen<HookRef[]>>;
  /** Changes whenever plugins, codeHashes, cards, merged config, slot winners or additive ordering change. */
  hash: string;
}

/**
 * Every field a manifest may hold. Anything else is a load error: a field the
 * kernel does not read (a misspelling, or one from a newer API) would
 * otherwise be ignored silently, like an unsupported schema keyword.
 */
const MANIFEST_FIELDS: ReadonlySet<string> = new Set<keyof Manifest>([
  "id",
  "version",
  "engineApi",
  "requires",
  "zones",
  "store",
  "ops",
  "actions",
  "setup",
  "legal",
  "slots",
  "overrides",
  "hooks",
  "interceptors",
  "actionInterceptors",
  "queries",
  "modifiers",
]);

function loadError(params: Record<string, Json>): KernelError {
  return kernelError("PLUGIN_LOAD", params);
}

/**
 * Semver caret range (`^major.minor` or `^major.minor.patch`).
 * Used for `manifest.engineApi` and SDK version compatibility checks.
 */
function parseApiRange(range: unknown): { major: number; minor: number; patch: number; hasPatch: boolean } | null {
  const match = typeof range === "string" ? /^\^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(range.trim()) : null;
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] !== undefined ? Number(match[3]) : 0,
    hasPatch: match[3] !== undefined,
  };
}

function wantedApi(range: unknown): { wantedMajor: number | null; wantedMinor: number | null } {
  const parsed = parseApiRange(range);
  return { wantedMajor: parsed?.major ?? null, wantedMinor: parsed?.minor ?? null };
}

/**
 * Standard semver caret compatibility:
 * - `^0.0` / `^0.0.x`: matches `0.0.*` (or exact patch when specified)
 * - `^0.y` / `^0.y.z` (`y > 0`): matches `0.y.*` with `patch >= z`
 * - `^X.y` / `^X.y.z` (`X >= 1`): matches `X.*.*` with `(minor, patch) >= (y, z)`
 */
export function isApiCompatible(range: string, version: string): boolean {
  const parsed = parseApiRange(range);
  if (!parsed) return false;
  const vMatch = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!vMatch) return false;
  const major = Number(vMatch[1]);
  const minor = Number(vMatch[2]);
  const patch = Number(vMatch[3]);
  if (parsed.major !== major) return false;
  if (parsed.major === 0) {
    if (parsed.minor !== minor) return false;
    if (parsed.minor === 0 && parsed.hasPatch) return patch === parsed.patch;
    return patch >= parsed.patch;
  }
  return minor > parsed.minor || (minor === parsed.minor && patch >= parsed.patch);
}

const VISIBILITIES: ReadonlySet<string> = new Set<Visibility>(["all", "owner", "none"]);
const ZONE_OWNERS: ReadonlySet<string> = new Set(["seat", "shared"]);
const STORE_SCOPES: ReadonlySet<string> = new Set(["shared", "seat"]);
const TRUST_TIERS: ReadonlySet<string> = new Set<PluginTrust>(["trusted", "sandboxed"]);
const LOAD_OPTION_FIELDS: ReadonlySet<string> = new Set(["policy"]);
const POLICY_FIELDS: ReadonlySet<string> = new Set(["trust", "grants"]);
const GRANT_LIST_FIELDS: ReadonlySet<string> = new Set([
  "overrideSlots",
  "interceptOps",
  "interceptActions",
  "modifyQueries",
  "visibilityZones",
  "mutateZones",
]);
const GRANT_BOOL_FIELDS: ReadonlySet<string> = new Set(["legalFilter", "finish"]);

const EMPTY_GRANTS: NormalizedPluginGrants = deepFreeze({
  overrideSlots: [],
  interceptOps: [],
  interceptActions: [],
  modifyQueries: [],
  visibilityZones: [],
  mutateZones: [],
  legalFilter: false,
  finish: false,
});

function parsePolicyOptions(
  rawOptions: LoadOptions,
): ReadonlyMap<string, { trust: PluginTrust; grants: NormalizedPluginGrants }> {
  if (rawOptions === null || typeof rawOptions !== "object" || Array.isArray(rawOptions)) {
    throw loadError({ reason: "invalid_policy" });
  }
  const optsRec = rawOptions as Record<string, unknown>;
  for (const key of Object.keys(optsRec)) {
    if (!LOAD_OPTION_FIELDS.has(key)) {
      throw loadError({ reason: "invalid_policy", key });
    }
  }
  const out = new Map<string, { trust: PluginTrust; grants: NormalizedPluginGrants }>();
  if (rawOptions.policy === undefined) return out;
  const policyObj = cloneData(rawOptions.policy as Json, "load_policy");
  if (!isPlainRecord(policyObj)) {
    throw loadError({ reason: "invalid_policy" });
  }
  for (const [pluginId, rawPolicy] of Object.entries(policyObj)) {
    if (!isPlainRecord(rawPolicy)) {
      throw loadError({ reason: "invalid_policy", plugin: pluginId });
    }
    for (const key of Object.keys(rawPolicy)) {
      if (!POLICY_FIELDS.has(key)) {
        throw loadError({ reason: "invalid_policy", plugin: pluginId, key });
      }
    }
    let trust: PluginTrust = "trusted";
    if (rawPolicy.trust !== undefined) {
      if (typeof rawPolicy.trust !== "string" || !TRUST_TIERS.has(rawPolicy.trust)) {
        throw loadError({ reason: "invalid_trust", plugin: pluginId });
      }
      trust = rawPolicy.trust as PluginTrust;
    }
    let grants: NormalizedPluginGrants = EMPTY_GRANTS;
    if (rawPolicy.grants !== undefined) {
      if (trust !== "sandboxed") {
        throw loadError({ reason: "grants_require_sandbox", plugin: pluginId });
      }
      if (!isPlainRecord(rawPolicy.grants)) {
        throw loadError({ reason: "invalid_grant", plugin: pluginId });
      }
      const parsedLists: Record<string, string[]> = {
        overrideSlots: [],
        interceptOps: [],
        interceptActions: [],
        modifyQueries: [],
        visibilityZones: [],
        mutateZones: [],
      };
      let legalFilter = false;
      let finish = false;
      for (const [grantKey, grantVal] of Object.entries(rawPolicy.grants)) {
        if (GRANT_LIST_FIELDS.has(grantKey)) {
          if (!Array.isArray(grantVal)) {
            throw loadError({ reason: "invalid_grant", plugin: pluginId, grant: grantKey });
          }
          const uniq = new Set<string>();
          for (const item of grantVal) {
            if (typeof item !== "string" || !ID_PATTERN.test(item)) {
              throw loadError({ reason: "invalid_grant", plugin: pluginId, grant: grantKey });
            }
            uniq.add(item);
          }
          parsedLists[grantKey] = [...uniq].sort();
        } else if (GRANT_BOOL_FIELDS.has(grantKey)) {
          if (typeof grantVal !== "boolean") {
            throw loadError({ reason: "invalid_grant", plugin: pluginId, grant: grantKey });
          }
          if (grantKey === "legalFilter") legalFilter = grantVal;
          else finish = grantVal;
        } else {
          throw loadError({ reason: "unknown_grant_key", plugin: pluginId, grant: grantKey });
        }
      }
      grants = deepFreeze({
        overrideSlots: parsedLists.overrideSlots!,
        interceptOps: parsedLists.interceptOps!,
        interceptActions: parsedLists.interceptActions!,
        modifyQueries: parsedLists.modifyQueries!,
        visibilityZones: parsedLists.visibilityZones!,
        mutateZones: parsedLists.mutateZones!,
        legalFilter,
        finish,
      });
    }
    out.set(pluginId, { trust, grants });
  }
  return out;
}

const ZONE_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "owner",
  "keyed",
  "cards",
  "count",
  "backInfo",
  "backFields",
  "attrs",
]);
const ZONE_ATTR_FIELDS: ReadonlySet<string> = new Set(["initial", "visibility"]);
const STORE_FIELDS: ReadonlySet<string> = new Set(["id", "scope", "visibility", "initial"]);
const OP_FIELDS: ReadonlySet<string> = new Set(["id", "handler"]);
const ACTION_FIELDS: ReadonlySet<string> = new Set(["id", "handler", "validate"]);
const QUERY_FIELDS: ReadonlySet<string> = new Set(["id", "handler"]);

function checkSubKeys(record: Record<string, Json>, allowed: ReadonlySet<string>, pluginId: string, field: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw loadError({ reason: "invalid_manifest", plugin: pluginId, field, key });
    }
  }
}

function isPlainRecord(value: unknown): value is Record<string, Json> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function plainList(raw: unknown, field: string, pluginId: string): Array<Record<string, Json>> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw loadError({ reason: "invalid_manifest", plugin: pluginId, field });
  const out: Array<Record<string, Json>> = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) throw loadError({ reason: "invalid_manifest", plugin: pluginId, field });
    out.push(item);
  }
  return out;
}

/**
 * Validates manifests, builds the registries, merges config and resolves
 * conflicts, once per match (§A4, §A7). The bundles array is the plugins
 * array: it sets load order and the default hook order. `layers` holds the
 * preset and the match's own overrides; every layer is checked against each
 * plugin's schema. Any problem throws a kernel error with key-only params:
 * PLUGIN_LOAD for a bundle, INVALID_CONFIG for a config layer (`layer` names
 * it), RULE_CONFLICT for a rule slot two plugins override with no winner named.
 */
export function loadRuleset(
  bundles: readonly PluginBundle[],
  layers: RulesetLayers = {},
  options: LoadOptions = {},
): Ruleset {
  if (!Array.isArray(bundles)) throw loadError({ reason: "invalid_bundles" });
  const policyMap = parsePolicyOptions(options);
  const plugins = new Map<string, LoadedPlugin>();
  const schemas = new Map<string, SchemaNode>();
  const defaults = new Map<string, Json>();
  const zones = new Map<string, ZoneDecl & { plugin: string }>();
  const store = new Map<string, StoreDecl & { plugin: string }>();
  const ops = new Map<string, HandlerRef>();
  const actions = new Map<string, HandlerRef>();
  const actionValidators = new Map<string, HandlerRef>();
  const queries = new Map<string, HandlerRef>();
  const setup: HandlerRef[] = [];
  const legal: HandlerRef[] = [];
  const cards = new Map<string, Readonly<CardRecord>>();
  const cardOwners = new Map<string, string>();
  const cardOrder: string[] = [];
  const conflicts = new ConflictDeclarations();

  for (const bundle of bundles) {
    if (bundle === null || typeof bundle !== "object" || Array.isArray(bundle)) {
      throw loadError({ reason: "invalid_bundle" });
    }
    const manifest = cloneData(bundle.manifest, "manifest");
    if (!isPlainRecord(manifest)) throw loadError({ reason: "invalid_manifest" });
    const pluginId = manifest.id;
    if (typeof pluginId !== "string" || !PLUGIN_ID_PATTERN.test(pluginId)) {
      throw loadError({ reason: "invalid_plugin_id" });
    }
    for (const field of Object.keys(manifest)) {
      if (!MANIFEST_FIELDS.has(field)) throw loadError({ reason: "invalid_manifest", plugin: pluginId, field });
    }
    if (plugins.has(pluginId)) throw loadError({ reason: "duplicate_plugin", plugin: pluginId });
    if (typeof manifest.version !== "string" || manifest.version.length === 0) {
      throw loadError({ reason: "invalid_manifest", plugin: pluginId, field: "version" });
    }
    if (!isApiCompatible(manifest.engineApi as string, KERNEL_API_VERSION)) {
      throw loadError({
        reason: "engine_api_mismatch",
        plugin: pluginId,
        // Numbers, not the manifest string: error params hold key-shaped strings only (§A6).
        ...wantedApi(manifest.engineApi),
        kernel: KERNEL_API_VERSION,
      });
    }
    if (manifest.requires !== undefined) {
      if (!Array.isArray(manifest.requires)) {
        throw loadError({ reason: "invalid_manifest", plugin: pluginId, field: "requires" });
      }
      for (const dep of manifest.requires) {
        if (typeof dep !== "string") {
          throw loadError({ reason: "invalid_manifest", plugin: pluginId, field: "requires" });
        }
        if (!plugins.has(dep)) {
          throw loadError({ reason: "missing_requirement", plugin: pluginId, requires: dep });
        }
      }
    }

    const policy = policyMap.get(pluginId) ?? { trust: "trusted" as PluginTrust, grants: EMPTY_GRANTS };
    const hasSource = bundle.source !== undefined;
    const hasHandlers = bundle.handlers !== undefined;
    if (hasSource && hasHandlers) {
      throw loadError({ reason: "ambiguous_bundle", plugin: pluginId });
    }
    if (hasSource) {
      if (typeof bundle.source !== "string" || bundle.source.length === 0) {
        throw loadError({ reason: "invalid_source", plugin: pluginId });
      }
      if (policy.trust !== "sandboxed") {
        throw loadError({ reason: "source_requires_sandbox", plugin: pluginId });
      }
      throw loadError({ reason: "sandbox_runtime_unavailable", plugin: pluginId });
    }

    if (bundle.handlers === null || typeof bundle.handlers !== "object" || Array.isArray(bundle.handlers)) {
      throw loadError({ reason: "invalid_handlers", plugin: pluginId });
    }
    const handlerNames = new Set<string>();
    for (const [name, fn] of Object.entries(bundle.handlers)) {
      if (typeof fn !== "function") {
        throw loadError({ reason: "invalid_handler", plugin: pluginId, handler: name });
      }
      handlerNames.add(name);
    }
    const needHandler = (name: string | undefined, where: string): void => {
      if (name !== undefined && !handlerNames.has(name)) {
        throw loadError({ reason: "missing_handler", plugin: pluginId, handler: name, where });
      }
    };

    for (const rawZone of plainList(manifest.zones, "zones", pluginId)) {
      checkSubKeys(rawZone, ZONE_FIELDS, pluginId, "zones");
      if (typeof rawZone.id !== "string" || !ID_PATTERN.test(rawZone.id)) {
        throw loadError({ reason: "invalid_zone_id", plugin: pluginId });
      }
      if (zones.has(rawZone.id)) throw loadError({ reason: "duplicate_zone", zone: rawZone.id });
      if (
        typeof rawZone.owner !== "string" ||
        !ZONE_OWNERS.has(rawZone.owner) ||
        typeof rawZone.keyed !== "boolean" ||
        typeof rawZone.cards !== "string" ||
        !VISIBILITIES.has(rawZone.cards) ||
        typeof rawZone.count !== "string" ||
        !VISIBILITIES.has(rawZone.count)
      ) {
        throw loadError({ reason: "invalid_manifest", plugin: pluginId, field: "zones" });
      }
      if (rawZone.backInfo !== undefined && (typeof rawZone.backInfo !== "string" || !VISIBILITIES.has(rawZone.backInfo))) {
        throw loadError({ reason: "invalid_manifest", plugin: pluginId, field: "zones" });
      }
      if (
        rawZone.backFields !== undefined &&
        (!Array.isArray(rawZone.backFields) || rawZone.backFields.some((f) => typeof f !== "string" || !ID_PATTERN.test(f)))
      ) {
        throw loadError({ reason: "invalid_manifest", plugin: pluginId, field: "zones" });
      }
      if (rawZone.attrs !== undefined) {
        if (!isPlainRecord(rawZone.attrs)) {
          throw loadError({ reason: "invalid_manifest", plugin: pluginId, field: "zones" });
        }
        for (const [attrName, attrDecl] of Object.entries(rawZone.attrs)) {
          if (
            !ID_PATTERN.test(attrName) ||
            !isPlainRecord(attrDecl) ||
            typeof attrDecl.visibility !== "string" ||
            !VISIBILITIES.has(attrDecl.visibility) ||
            !Object.hasOwn(attrDecl, "initial")
          ) {
            throw loadError({ reason: "invalid_manifest", plugin: pluginId, field: "zones" });
          }
          checkSubKeys(attrDecl, ZONE_ATTR_FIELDS, pluginId, "zones");
          if (!hasOnlyKeys(attrDecl.initial!)) {
            throw loadError({ reason: "invalid_attr_initial", plugin: pluginId, zone: rawZone.id, attr: attrName });
          }
        }
      }
      zones.set(rawZone.id, { ...(rawZone as unknown as ZoneDecl), plugin: pluginId });
    }

    for (const rawEntry of plainList(manifest.store, "store", pluginId)) {
      checkSubKeys(rawEntry, STORE_FIELDS, pluginId, "store");
      if (typeof rawEntry.id !== "string" || !ID_PATTERN.test(rawEntry.id)) {
        throw loadError({ reason: "invalid_store_id", plugin: pluginId });
      }
      if (store.has(rawEntry.id)) throw loadError({ reason: "duplicate_store", store: rawEntry.id });
      if (
        typeof rawEntry.scope !== "string" ||
        !STORE_SCOPES.has(rawEntry.scope) ||
        typeof rawEntry.visibility !== "string" ||
        !VISIBILITIES.has(rawEntry.visibility) ||
        !Object.hasOwn(rawEntry, "initial")
      ) {
        throw loadError({ reason: "invalid_manifest", plugin: pluginId, field: "store" });
      }
      if (!hasOnlyKeys(rawEntry.initial!)) {
        throw loadError({ reason: "invalid_store_initial", plugin: pluginId, store: rawEntry.id });
      }
      store.set(rawEntry.id, { ...(rawEntry as unknown as StoreDecl), plugin: pluginId });
    }

    const register = (
      map: Map<string, HandlerRef>,
      rawDecls: unknown,
      field: string,
      kind: string,
      allowedKeys: ReadonlySet<string>,
    ): Array<Record<string, Json>> => {
      const list = plainList(rawDecls, field, pluginId);
      for (const decl of list) {
        checkSubKeys(decl, allowedKeys, pluginId, field);
        if (typeof decl.id !== "string" || !ID_PATTERN.test(decl.id)) {
          throw loadError({ reason: `invalid_${kind}_id`, plugin: pluginId });
        }
        if (map.has(decl.id)) {
          throw loadError({ reason: `duplicate_${kind}`, id: decl.id, plugin: pluginId });
        }
        if (typeof decl.handler !== "string") {
          throw loadError({ reason: "invalid_manifest", plugin: pluginId, field });
        }
        needHandler(decl.handler, `${kind}:${decl.id}`);
        map.set(decl.id, { plugin: pluginId, handler: decl.handler });
      }
      return list;
    };
    register(ops, manifest.ops, "ops", "op", OP_FIELDS);
    const actionList = register(actions, manifest.actions, "actions", "action", ACTION_FIELDS);
    for (const decl of actionList) {
      if (decl.validate !== undefined) {
        if (typeof decl.validate !== "string") {
          throw loadError({ reason: "invalid_manifest", plugin: pluginId, field: "actions" });
        }
        needHandler(decl.validate, `actionValidate:${decl.id as string}`);
        actionValidators.set(decl.id as string, { plugin: pluginId, handler: decl.validate });
      }
    }
    register(queries, manifest.queries, "queries", "query", QUERY_FIELDS);

    if (manifest.setup !== undefined) {
      if (typeof manifest.setup !== "string") {
        throw loadError({ reason: "invalid_manifest", plugin: pluginId, field: "setup" });
      }
      needHandler(manifest.setup, "setup");
      setup.push({ plugin: pluginId, handler: manifest.setup });
    }
    if (manifest.legal !== undefined) {
      if (typeof manifest.legal !== "string") {
        throw loadError({ reason: "invalid_manifest", plugin: pluginId, field: "legal" });
      }
      needHandler(manifest.legal, "legal");
      legal.push({ plugin: pluginId, handler: manifest.legal });
    }
    conflicts.declare(pluginId, manifest as unknown as Manifest, needHandler);

    if (bundle.cards !== undefined) {
      if (!Array.isArray(bundle.cards)) {
        throw loadError({ reason: "invalid_cards", plugin: pluginId });
      }
      for (const card of bundle.cards) {
        const record = cloneData(card, `cards:${pluginId}`);
        if (!isPlainRecord(record) || typeof record.id !== "string" || !ID_PATTERN.test(record.id)) {
          throw loadError({ reason: "invalid_card_id", plugin: pluginId });
        }
        if (!hasOnlyKeys(record)) {
          throw loadError({ reason: "invalid_card_data", plugin: pluginId, card: record.id });
        }
        if (cards.has(record.id)) throw loadError({ reason: "duplicate_card", card: record.id });
        cards.set(record.id, deepFreeze(record as CardRecord));
        cardOwners.set(record.id, pluginId);
        cardOrder.push(record.id);
      }
    }

    let codeHash: string | null = null;
    if (bundle.codeHash !== undefined) {
      if (typeof bundle.codeHash !== "string" || bundle.codeHash.length === 0) {
        throw loadError({ reason: "invalid_code_hash", plugin: pluginId });
      }
      codeHash = bundle.codeHash;
    }

    const configSchema =
      bundle.configSchema === undefined ? null : cloneData(bundle.configSchema, `schema:${pluginId}`);
    const pluginDefaults = cloneData(bundle.config ?? null, `config:${pluginId}`);
    if (configSchema !== null) {
      const compiled = compileSchema(configSchema);
      if (isSchemaProblem(compiled)) {
        throw loadError({ reason: "invalid_config_schema", plugin: pluginId, ...compiled });
      }
      const problem = validate(compiled, pluginDefaults);
      if (problem) throw invalidConfig({ layer: "defaults", plugin: pluginId, ...problem });
      schemas.set(pluginId, compiled);
    } else if (pluginDefaults !== null) {
      throw loadError({ reason: "missing_config_schema", plugin: pluginId });
    }
    defaults.set(pluginId, pluginDefaults);

    plugins.set(pluginId, {
      id: pluginId,
      version: manifest.version,
      manifest: deepFreeze(manifest as unknown as Manifest),
      handlers: Object.freeze({ ...bundle.handlers }),
      config: null, // set below, once every layer is merged
      configSchema: deepFreeze(configSchema),
      codeHash,
      trust: policy.trust,
      grants: policy.grants,
    });
  }

  for (const policyPluginId of policyMap.keys()) {
    if (!plugins.has(policyPluginId)) {
      throw loadError({ reason: "unknown_policy_plugin", plugin: policyPluginId });
    }
  }

  conflicts.checkTargets(ops, actions, queries, zones);

  const parsed: ParsedLayer[] = [];
  if (layers.preset !== undefined) parsed.push(parseLayer("preset", layers.preset));
  if (layers.match !== undefined) parsed.push(parseLayer("match", layers.match));

  const merged = mergeLayers(plugins, schemas, defaults, parsed);
  for (const [id, plugin] of plugins) plugins.set(id, { ...plugin, config: deepFreeze(merged.get(id)!) });

  const pluginIds = new Set(plugins.keys());
  for (const layer of parsed) conflicts.checkLayer(layer, pluginIds);
  const { slots, hooks, interceptors, actionInterceptors, modifiers } = conflicts.resolve(parsed, pluginIds);

  // Enforce load-time target-scoped default-deny grants for `sandboxed` plugins
  // (evaluated after `optional: true` filtering on active resolved declarations).
  for (const [slotId, res] of slots) {
    for (const contender of res.contenders) {
      const p = plugins.get(contender)!;
      if (p.trust === "sandboxed" && !p.grants.overrideSlots.includes(slotId)) {
        throw loadError({ reason: "missing_grant", plugin: p.id, grant: "overrideSlots", target: slotId });
      }
    }
  }
  for (const [opId, stages] of interceptors) {
    const owner = ops.get(opId)!.plugin;
    for (const hook of [...stages.instead, ...stages.before, ...stages.after]) {
      if (hook.plugin === owner) continue;
      const p = plugins.get(hook.plugin)!;
      if (p.trust === "sandboxed" && !p.grants.interceptOps.includes(opId)) {
        throw loadError({ reason: "missing_grant", plugin: p.id, grant: "interceptOps", target: opId });
      }
    }
  }
  for (const [actionId, stages] of actionInterceptors) {
    const owner = actions.get(actionId)!.plugin;
    for (const hook of [...stages.instead, ...stages.before, ...stages.after]) {
      if (hook.plugin === owner) continue;
      const p = plugins.get(hook.plugin)!;
      if (p.trust === "sandboxed" && !p.grants.interceptActions.includes(actionId)) {
        throw loadError({ reason: "missing_grant", plugin: p.id, grant: "interceptActions", target: actionId });
      }
    }
  }
  for (const [queryId, list] of modifiers) {
    const owner = queries.get(queryId)!.plugin;
    for (const mod of list) {
      if (mod.plugin === owner) continue;
      const p = plugins.get(mod.plugin)!;
      if (p.trust === "sandboxed" && !p.grants.modifyQueries.includes(queryId)) {
        throw loadError({ reason: "missing_grant", plugin: p.id, grant: "modifyQueries", target: queryId });
      }
    }
  }
  for (const hook of hooks.get("legalFilter") ?? []) {
    const p = plugins.get(hook.plugin)!;
    if (p.trust === "sandboxed" && !p.grants.legalFilter) {
      throw loadError({ reason: "missing_grant", plugin: p.id, grant: "legalFilter" });
    }
  }
  for (const hook of hooks.get("visibility") ?? []) {
    const p = plugins.get(hook.plugin)!;
    if (p.trust !== "sandboxed") continue;
    // Unscoped visibility hooks apply across all zones; sandboxed plugins must scope via `zones`.
    if (!hook.zones || hook.zones.length === 0) {
      throw loadError({ reason: "missing_grant", plugin: p.id, grant: "visibilityZones" });
    }
    for (const zoneId of hook.zones) {
      const zone = zones.get(zoneId)!;
      if (zone.plugin !== p.id && !p.grants.visibilityZones.includes(zoneId)) {
        throw loadError({ reason: "missing_grant", plugin: p.id, grant: "visibilityZones", target: zoneId });
      }
    }
  }

  const hash = hashData({
    kernel: KERNEL_API_VERSION,
    plugins: [...plugins.values()].map((p) => ({
      id: p.id,
      version: p.version,
      manifest: p.manifest,
      config: p.config,
      configSchema: p.configSchema,
      codeHash: p.codeHash,
      trust: p.trust,
      grants: p.grants,
      handlers: Object.keys(p.handlers).sort(),
    })),
    cards: cardOrder.map((id) => cards.get(id)),
    slots: [...slots].map(([slot, resolution]) => [slot, resolution.winner]),
    hooks: [...hooks].map(([point, list]) => [point, list.map((h) => h.id)]),
    interceptors: [...interceptors].map(([op, stages]) => [
      op,
      {
        instead: stages.instead.map((i) => i.id),
        before: stages.before.map((i) => i.id),
        after: stages.after.map((i) => i.id),
      },
    ]),
    actionInterceptors: [...actionInterceptors].map(([action, stages]) => [
      action,
      {
        instead: stages.instead.map((i) => i.id),
        before: stages.before.map((i) => i.id),
        after: stages.after.map((i) => i.id),
      },
    ]),
    modifiers: [...modifiers].map(([query, list]) => [query, list.map((m) => m.id)]),
  });

  return {
    plugins,
    pluginOrder: [...plugins.keys()],
    zones,
    store,
    ops,
    actions,
    actionValidators,
    queries,
    setup,
    legal,
    cards,
    cardOwners,
    cardOrder,
    slots,
    hooks,
    interceptors,
    actionInterceptors,
    modifiers,
    hash,
  };
}

/**
 * Applies the layers in order. After each layer the merged value is checked
 * against the full schema; the value before it was valid, so a failure is
 * that layer's own.
 */
function mergeLayers(
  plugins: ReadonlyMap<string, LoadedPlugin>,
  schemas: ReadonlyMap<string, SchemaNode>,
  defaults: ReadonlyMap<string, Json>,
  layers: readonly ParsedLayer[],
): Map<string, Json> {
  const merged = new Map(defaults);
  for (const layer of layers) {
    for (const [pluginId, patch] of Object.entries(layer.config)) {
      const fail = (path: string, reason: string): KernelError =>
        invalidConfig({ layer: layer.name, plugin: pluginId, path, reason });
      if (!plugins.has(pluginId)) {
        if (skipsAbsentPlugins(layer)) continue; // a shared preset may configure plugins this match lacks
        throw fail(".", "unknown_plugin");
      }
      const schema = schemas.get(pluginId);
      if (!schema) throw fail(".", "no_schema");
      const next = mergeConfig(merged.get(pluginId)!, patch);
      const problem = validate(schema, next);
      if (problem) throw fail(problem.path, problem.reason);
      merged.set(pluginId, next);
    }
  }
  return merged;
}
