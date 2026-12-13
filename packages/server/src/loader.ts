import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  extractPluginBundle,
  extractPluginPack,
  type PluginBundle,
  type PluginPack,
} from "@innovation/engine";
import { PluginRegistry } from "./ports.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function selectExportTarget(exp: unknown): string | null {
  if (typeof exp === "string") return exp;
  if (!isRecord(exp)) return null;
  if ("." in exp) {
    return selectExportTarget(exp["."]);
  }
  for (const cond of ["import", "default"] as const) {
    if (cond in exp) {
      const picked = selectExportTarget(exp[cond]);
      if (picked) return picked;
    }
  }
  return null;
}

/**
 * Resolves the built package entrypoint of a local package directory strictly
 * through `package.json` `exports["."]` (or `main` when `exports` is absent).
 * Never guesses raw `src/index.ts` paths and refuses paths escaping `dir`.
 */
export function resolvePackageEntry(dir: string): string {
  const absDir = resolve(dir);
  const pkgPath = join(absDir, "package.json");
  if (!existsSync(pkgPath)) {
    throw new Error(`Plugin directory is missing package.json: ${dir}`);
  }
  let pkg: unknown;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch (err) {
    throw new Error(`Invalid package.json in plugin directory: ${dir}`, { cause: err });
  }
  if (!isRecord(pkg)) {
    throw new Error(`package.json must be a JSON object: ${dir}`);
  }
  const relTarget =
    pkg.exports !== undefined
      ? selectExportTarget(pkg.exports)
      : typeof pkg.main === "string"
        ? pkg.main
        : null;
  if (!relTarget || relTarget.length === 0) {
    throw new Error(`Plugin package.json must declare a "." export (import/default) or main entry: ${dir}`);
  }
  const resolved = resolve(absDir, relTarget);
  if (resolved === absDir || !resolved.startsWith(absDir + sep)) {
    throw new Error(`Plugin package export must resolve to a file inside package root: ${relTarget}`);
  }
  if (!existsSync(resolved)) {
    throw new Error(`Plugin package entry "${relTarget}" does not exist (run the package build first)`);
  }
  if (!statSync(resolved).isFile()) {
    throw new Error(`Plugin package entry "${relTarget}" must be a file, not a directory`);
  }
  const realDir = realpathSync(absDir);
  const realResolved = realpathSync(resolved);
  if (realResolved === realDir || !realResolved.startsWith(realDir + sep)) {
    throw new Error(`Plugin package export symlink escapes package root: ${relTarget}`);
  }
  return realResolved;
}

function isLocalPathSpecifier(specifier: string): boolean {
  return specifier.startsWith(".") || isAbsolute(specifier);
}

async function importPluginSpecifier(specifierOrDir: string): Promise<unknown> {
  if (specifierOrDir.startsWith("file://")) {
    return import(specifierOrDir);
  }
  if (isLocalPathSpecifier(specifierOrDir)) {
    const abs = resolve(specifierOrDir);
    if (!existsSync(abs)) {
      throw new Error(`Plugin path does not exist: ${specifierOrDir}`);
    }
    const entry = statSync(abs).isDirectory() ? resolvePackageEntry(abs) : abs;
    return import(pathToFileURL(entry).href);
  }
  return import(specifierOrDir);
}

function validatePackShape(pack: PluginPack, sourceLabel: string): PluginPack {
  if (pack.plugins.length === 0) {
    throw new Error(`Plugin pack "${sourceLabel}" exported zero plugins`);
  }
  const ids = new Set<string>();
  for (const bundle of pack.plugins) {
    const id = bundle.manifest.id;
    if (ids.has(id)) {
      throw new Error(`Plugin pack "${sourceLabel}" contains duplicate plugin id "${id}"`);
    }
    ids.add(id);
  }
  if (pack.defaultPlugins) {
    for (const id of pack.defaultPlugins) {
      if (!ids.has(id)) {
        throw new Error(`Plugin pack "${sourceLabel}" defaultPlugins references unknown plugin "${id}"`);
      }
    }
  }
  return pack;
}

/**
 * Loads a single typed `PluginModule` (`createPlugin()`) from a package
 * specifier, local package directory (via `package.json` `exports`), or module file.
 */
export async function loadPluginModule(specifierOrDir: string): Promise<PluginBundle> {
  const mod = await importPluginSpecifier(specifierOrDir);
  const bundle = extractPluginBundle(mod);
  if (!bundle) {
    throw new Error(
      `Module "${specifierOrDir}" does not export a valid PluginModule (expected createPlugin(): PluginBundle)`,
    );
  }
  return bundle;
}

/**
 * Loads a typed `PluginPackModule` (`createPluginPack()`) — or wraps a single
 * `PluginModule` (`createPlugin()`) into a one-plugin `PluginPack` — via clean
 * `package.json` `exports` resolution.
 */
export async function loadPluginPack(specifierOrDir: string): Promise<PluginPack> {
  const mod = await importPluginSpecifier(specifierOrDir);
  const pack = extractPluginPack(mod);
  if (pack) {
    return validatePackShape(pack, specifierOrDir);
  }
  const single = extractPluginBundle(mod);
  if (single) {
    return validatePackShape({ plugins: [single] }, specifierOrDir);
  }
  throw new Error(
    `Module "${specifierOrDir}" does not export a valid PluginPackModule (createPluginPack) or PluginModule (createPlugin)`,
  );
}

/** Loads one or more plugin packs/modules into a single `PluginRegistry`. */
export async function loadPluginRegistry(specifiers: readonly string[]): Promise<PluginRegistry> {
  const registry = new PluginRegistry();
  for (const specifier of specifiers) {
    const pack = await loadPluginPack(specifier);
    registry.registerPack(pack);
  }
  return registry;
}

/**
 * Builds a `PluginRegistry` from `PLUGIN_PACK` and/or comma-separated
 * `PLUGIN_MODULES` environment variables. Returns an empty registry when unset.
 */
export async function loadRegistryFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<PluginRegistry> {
  const specifiers: string[] = [];
  const pack = env.PLUGIN_PACK?.trim();
  if (pack) specifiers.push(pack);
  const modules = env.PLUGIN_MODULES?.trim();
  if (modules) {
    for (const part of modules.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length > 0) specifiers.push(trimmed);
    }
  }
  if (specifiers.length === 0) return new PluginRegistry();
  return loadPluginRegistry(specifiers);
}
