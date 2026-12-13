import type { ConfigLayer } from "./config.js";
import type { PluginBundle } from "./types.js";

/** Canonical module export contract for a single plugin package. */
export interface PluginModule {
  createPlugin(): PluginBundle;
}

/**
 * Canonical pack contract for a package/repo shipping multiple plugins and
 * named presets (e.g. a base game + expansions + official preset).
 */
export interface PluginPack {
  /** Plugins in deterministic load order. */
  readonly plugins: readonly PluginBundle[];
  /** Optional named preset config layers (e.g. `{ official: ... }`). */
  readonly presets?: Readonly<Record<string, ConfigLayer>>;
  /** Optional default plugin IDs used when match creation omits `plugins`. */
  readonly defaultPlugins?: readonly string[];
}

/** Canonical module export contract for a plugin-pack package. */
export interface PluginPackModule {
  createPluginPack(): PluginPack;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Runtime shape check for a `PluginBundle` (native or source). */
export function isPluginBundle(value: unknown): value is PluginBundle {
  if (!isObjectRecord(value)) return false;
  if (!isObjectRecord(value.manifest)) return false;
  if (typeof value.manifest.id !== "string" || value.manifest.id.length === 0) return false;
  const hasHandlers = isObjectRecord(value.handlers);
  const hasSource = typeof value.source === "string" && value.source.length > 0;
  return hasHandlers !== hasSource;
}

/** Runtime shape check for a `PluginModule` (`{ createPlugin() }`). */
export function isPluginModule(value: unknown): value is PluginModule {
  return isObjectRecord(value) && typeof value.createPlugin === "function";
}

/** Runtime shape check for a `PluginPack` (`{ plugins, presets?, defaultPlugins? }`). */
export function isPluginPack(value: unknown): value is PluginPack {
  if (!isObjectRecord(value) || !Array.isArray(value.plugins)) return false;
  if (!value.plugins.every((p) => isPluginBundle(p))) return false;
  if (value.presets !== undefined && !isObjectRecord(value.presets)) return false;
  if (
    value.defaultPlugins !== undefined &&
    (!Array.isArray(value.defaultPlugins) || !value.defaultPlugins.every((id) => typeof id === "string"))
  ) {
    return false;
  }
  return true;
}

/** Runtime shape check for a `PluginPackModule` (`{ createPluginPack() }`). */
export function isPluginPackModule(value: unknown): value is PluginPackModule {
  return isObjectRecord(value) && typeof value.createPluginPack === "function";
}

/**
 * Extracts a `PluginBundle` from an imported plugin module using the typed
 * `PluginModule` (`createPlugin()`) contract (or a default export).
 * Never guesses ad-hoc `<id>Plugin()` symbol names.
 */
export function extractPluginBundle(mod: unknown): PluginBundle | null {
  if (isPluginModule(mod)) {
    const bundle = mod.createPlugin();
    return isPluginBundle(bundle) ? bundle : null;
  }
  if (isObjectRecord(mod) && "default" in mod) {
    const def = mod.default;
    if (isPluginBundle(def)) return def;
    if (isPluginModule(def)) {
      const bundle = def.createPlugin();
      return isPluginBundle(bundle) ? bundle : null;
    }
    if (typeof def === "function") {
      const bundle = (def as () => unknown)();
      return isPluginBundle(bundle) ? bundle : null;
    }
  }
  if (isPluginBundle(mod)) return mod;
  return null;
}

/**
 * Extracts a `PluginPack` from an imported pack module using the typed
 * `PluginPackModule` (`createPluginPack()`) contract (or a default export).
 * Returns `null` if the module does not export a valid `PluginPack`.
 */
export function extractPluginPack(mod: unknown): PluginPack | null {
  if (isPluginPackModule(mod)) {
    const pack = mod.createPluginPack();
    return isPluginPack(pack) ? pack : null;
  }
  if (isObjectRecord(mod) && "default" in mod) {
    const def = mod.default;
    if (isPluginPack(def)) return def;
    if (isPluginPackModule(def)) {
      const pack = def.createPluginPack();
      return isPluginPack(pack) ? pack : null;
    }
    if (typeof def === "function") {
      const pack = (def as () => unknown)();
      return isPluginPack(pack) ? pack : null;
    }
  }
  if (isPluginPack(mod)) return mod;
  return null;
}
