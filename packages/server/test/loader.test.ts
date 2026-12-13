import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createServer,
  defaultPluginRegistry,
  loadPluginModule,
  loadPluginPack,
  loadPluginRegistry,
  loadRegistryFromEnv,
  PluginRegistry,
  resolvePackageEntry,
} from "../src/index.ts";
import { reqJson, serverToyPlugin } from "./fixtures.ts";
import { syntheticGamePlugin } from "./synthetic-game-plugin.ts";

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> | T {
  const dir = mkdtempSync(join(tmpdir(), "innovation-loader-test-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    const out = fn(dir);
    if (out instanceof Promise) return out.finally(cleanup);
    cleanup();
    return out;
  } catch (err) {
    cleanup();
    throw err;
  }
}

describe("Typed plugin & pack discovery loader (no raw src/index.ts guessing)", () => {
  test("defaultPluginRegistry is empty and omits plugins -> 400 plugins_required unless defaultPlugins is configured", async () => {
    const empty = defaultPluginRegistry();
    expect(empty.listPlugins()).toEqual([]);
    expect(empty.getDefaultPlugins()).toEqual([]);

    const srv = createServer();
    try {
      const missing = await reqJson<{ error: { code: string; params: { reason: string } } }>(
        srv.app,
        "POST",
        "/matches",
        { body: { seats: ["alice", "bob"] } },
      );
      expect(missing.status).toBe(400);
      expect(missing.body.error.code).toBe("INVALID_REQUEST");
      expect(missing.body.error.params.reason).toBe("plugins_required");
    } finally {
      srv.close();
    }

    // PluginRegistry.fromPack wires plugins, presets, and defaultPlugins cleanly.
    const packRegistry = PluginRegistry.fromPack({
      plugins: [syntheticGamePlugin(), serverToyPlugin()],
      presets: { fast: { config: { synth: { scoring: { targetScore: 4 } } } } },
      defaultPlugins: ["synth"],
    });
    expect(packRegistry.listPlugins().map((p) => p.manifest.id)).toEqual(["synth", "toy"]);
    expect(packRegistry.listPresets()).toEqual(["fast"]);
    expect(packRegistry.getDefaultPlugins()).toEqual(["synth"]);
    expect(packRegistry.getPlugin("synth")?.manifest.id).toBe("synth");
  });

  test("resolvePackageEntry resolves package.json exports (string & conditional) and rejects missing dist or traversal", () => {
    withTempDir((dir) => {
      // 1. Conditional exports["."].import
      const pkgA = join(dir, "pkg-a");
      mkdirSync(join(pkgA, "dist"), { recursive: true });
      writeFileSync(join(pkgA, "dist/index.js"), "export {};\n");
      writeFileSync(
        join(pkgA, "package.json"),
        JSON.stringify({
          name: "pkg-a",
          exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
        }),
      );
      expect(resolvePackageEntry(pkgA)).toBe(realpathSync(join(pkgA, "dist/index.js")));

      // 2. Missing dist fails loudly (never silently falls back to src/index.ts!)
      const pkgMissing = join(dir, "pkg-missing");
      mkdirSync(join(pkgMissing, "src"), { recursive: true });
      writeFileSync(join(pkgMissing, "src/index.ts"), "export {};\n");
      writeFileSync(
        join(pkgMissing, "package.json"),
        JSON.stringify({ name: "pkg-missing", exports: { ".": "./dist/index.js" } }),
      );
      expect(() => resolvePackageEntry(pkgMissing)).toThrow(/does not exist/);

      // 3. Path traversal, directory targets, and symlink escapes are all rejected
      const pkgEscape = join(dir, "pkg-escape");
      mkdirSync(pkgEscape, { recursive: true });
      writeFileSync(
        join(pkgEscape, "package.json"),
        JSON.stringify({ name: "pkg-escape", exports: { ".": "../pkg-a/dist/index.js" } }),
      );
      expect(() => resolvePackageEntry(pkgEscape)).toThrow(/inside package root/);

      const pkgDot = join(dir, "pkg-dot");
      mkdirSync(join(pkgDot, "dist"), { recursive: true });
      writeFileSync(join(pkgDot, "package.json"), JSON.stringify({ name: "pkg-dot", exports: { ".": "." } }));
      expect(() => resolvePackageEntry(pkgDot)).toThrow(/inside package root/);

      const pkgDirTarget = join(dir, "pkg-dir-target");
      mkdirSync(join(pkgDirTarget, "dist"), { recursive: true });
      writeFileSync(
        join(pkgDirTarget, "package.json"),
        JSON.stringify({ name: "pkg-dir-target", exports: { ".": "./dist" } }),
      );
      expect(() => resolvePackageEntry(pkgDirTarget)).toThrow(/must be a file/);

      const pkgSymlink = join(dir, "pkg-symlink");
      mkdirSync(join(pkgSymlink, "dist"), { recursive: true });
      symlinkSync(join(pkgA, "dist/index.js"), join(pkgSymlink, "dist/index.js"));
      writeFileSync(
        join(pkgSymlink, "package.json"),
        JSON.stringify({ name: "pkg-symlink", exports: { ".": "./dist/index.js" } }),
      );
      expect(() => resolvePackageEntry(pkgSymlink)).toThrow(/symlink escapes package root/);
    });
  });

  test("loadPluginModule, loadPluginPack, loadPluginRegistry, and loadRegistryFromEnv load built packs cleanly", async () => {
    await withTempDir(async (dir) => {
      // Create a built single-plugin package exporting `createPlugin()`
      const modDir = join(dir, "single-plugin");
      mkdirSync(join(modDir, "dist"), { recursive: true });
      writeFileSync(
        join(modDir, "package.json"),
        JSON.stringify({
          name: "demo-single",
          type: "module",
          exports: { ".": { import: "./dist/index.js", default: "./dist/index.js" } },
        }),
      );
      writeFileSync(
        join(modDir, "dist/index.js"),
        `export function createPlugin() {
          return {
            manifest: { id: "alpha", version: "0.1.0", engineApi: "^0.1" },
            handlers: {},
          };
        }\n`,
      );

      // Create a built plugin-pack package exporting `createPluginPack()`
      const packDir = join(dir, "demo-pack");
      mkdirSync(join(packDir, "dist"), { recursive: true });
      writeFileSync(
        join(packDir, "package.json"),
        JSON.stringify({
          name: "demo-pack",
          type: "module",
          exports: { ".": { import: "./dist/index.js" } },
        }),
      );
      writeFileSync(
        join(packDir, "dist/index.js"),
        `export function createPluginPack() {
          return {
            plugins: [
              { manifest: { id: "core", version: "0.1.0", engineApi: "^0.1" }, handlers: {} },
              { manifest: { id: "ext", version: "0.1.0", engineApi: "^0.1", requires: ["core"] }, handlers: {} },
            ],
            presets: { standard: {} },
            defaultPlugins: ["core"],
          };
        }\n`,
      );

      // Create an invalid legacy package exporting only `<id>Plugin()` (must fail, never guess)
      const legacyDir = join(dir, "legacy-plugin");
      mkdirSync(join(legacyDir, "dist"), { recursive: true });
      writeFileSync(
        join(legacyDir, "package.json"),
        JSON.stringify({ name: "legacy", type: "module", exports: { ".": "./dist/index.js" } }),
      );
      writeFileSync(
        join(legacyDir, "dist/index.js"),
        `export function alphaPlugin() {
          return { manifest: { id: "alpha", version: "0.1.0", engineApi: "^0.1" }, handlers: {} };
        }\n`,
      );

      const single = await loadPluginModule(modDir);
      expect(single.manifest.id).toBe("alpha");

      const pack = await loadPluginPack(packDir);
      expect(pack.plugins.map((p) => p.manifest.id)).toEqual(["core", "ext"]);
      expect(pack.defaultPlugins).toEqual(["core"]);
      expect(Object.keys(pack.presets ?? {})).toEqual(["standard"]);

      // Single plugin module is also accepted by loadPluginPack
      const wrapped = await loadPluginPack(modDir);
      expect(wrapped.plugins.map((p) => p.manifest.id)).toEqual(["alpha"]);

      // Legacy ad-hoc `<id>Plugin()` export is rejected
      await expect(loadPluginModule(legacyDir)).rejects.toThrow(/PluginModule/);
      await expect(loadPluginPack(legacyDir)).rejects.toThrow(/PluginPackModule/);

      // Composed registry via loadPluginRegistry & loadRegistryFromEnv
      const reg = await loadPluginRegistry([packDir, modDir]);
      expect(reg.listPlugins().map((p) => p.manifest.id)).toEqual(["core", "ext", "alpha"]);
      expect(reg.getDefaultPlugins()).toEqual(["core"]);

      const envReg = await loadRegistryFromEnv({ PLUGIN_PACK: packDir, PLUGIN_MODULES: modDir });
      expect(envReg.listPlugins().map((p) => p.manifest.id)).toEqual(["core", "ext", "alpha"]);
      expect(envReg.listPresets()).toEqual(["standard"]);

      const emptyEnv = await loadRegistryFromEnv({});
      expect(emptyEnv.listPlugins()).toEqual([]);
    });
  });
});
