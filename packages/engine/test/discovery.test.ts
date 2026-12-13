import { describe, expect, test } from "bun:test";
import {
  extractPluginBundle,
  extractPluginPack,
  isApiCompatible,
  isPluginBundle,
  isPluginModule,
  isPluginPack,
  isPluginPackModule,
  KERNEL_API_VERSION,
  type PluginModule,
  type PluginPack,
  type PluginPackModule,
} from "../src/index.ts";
import { toyPlugin } from "./toy-plugin.ts";

describe("semver caret compatibility (isApiCompatible)", () => {
  test("handles 0.x strict minor rules and optional patch minimum", () => {
    expect(isApiCompatible("^0.1", KERNEL_API_VERSION)).toBe(true);
    expect(isApiCompatible("^0.1", "0.1.0")).toBe(true);
    expect(isApiCompatible("^0.1", "0.1.9")).toBe(true);
    expect(isApiCompatible("^0.1.2", "0.1.2")).toBe(true);
    expect(isApiCompatible("^0.1.2", "0.1.5")).toBe(true);
    expect(isApiCompatible("^0.1.2", "0.1.1")).toBe(false);
    expect(isApiCompatible("^0.1", "0.2.0")).toBe(false);
    expect(isApiCompatible("^0.2", "0.1.0")).toBe(false);
    expect(isApiCompatible("^0.0.1", "0.0.1")).toBe(true);
    expect(isApiCompatible("^0.0.1", "0.0.2")).toBe(false);
    expect(isApiCompatible("^0.0", "0.0.3")).toBe(true);
  });

  test("handles >=1.0 standard semver caret ranges (allows newer minors within same major)", () => {
    expect(isApiCompatible("^1.0", "1.0.0")).toBe(true);
    expect(isApiCompatible("^1.0", "1.2.0")).toBe(true);
    expect(isApiCompatible("^1.0", "1.9.4")).toBe(true);
    expect(isApiCompatible("^1.2", "1.2.0")).toBe(true);
    expect(isApiCompatible("^1.2", "1.3.0")).toBe(true);
    expect(isApiCompatible("^1.2", "1.1.9")).toBe(false);
    expect(isApiCompatible("^1.2.3", "1.2.3")).toBe(true);
    expect(isApiCompatible("^1.2.3", "1.2.2")).toBe(false);
    expect(isApiCompatible("^1.2.3", "1.3.0")).toBe(true);
    expect(isApiCompatible("^1.0", "2.0.0")).toBe(false);
  });

  test("rejects malformed ranges and versions", () => {
    expect(isApiCompatible("0.1", "0.1.0")).toBe(false);
    expect(isApiCompatible(">=0.1.0", "0.1.0")).toBe(false);
    expect(isApiCompatible("^1", "1.0.0")).toBe(false);
    expect(isApiCompatible("^0.1", "0.1")).toBe(false);
    expect(isApiCompatible("", "0.1.0")).toBe(false);
  });
});

describe("typed PluginModule and PluginPack discovery helpers", () => {
  test("validates and extracts PluginModule via createPlugin() or default export", () => {
    const bundle = toyPlugin();
    expect(isPluginBundle(bundle)).toBe(true);
    expect(isPluginBundle({ manifest: { id: "bad" } })).toBe(false);
    expect(isPluginBundle({ manifest: { id: "both" }, handlers: {}, source: "x" })).toBe(false);

    const mod: PluginModule = { createPlugin: () => toyPlugin() };
    expect(isPluginModule(mod)).toBe(true);
    expect(extractPluginBundle(mod)?.manifest.id).toBe("toy");

    // Default export shapes (factory function, bundle, or PluginModule)
    expect(extractPluginBundle({ default: () => toyPlugin() })?.manifest.id).toBe("toy");
    expect(extractPluginBundle({ default: bundle })?.manifest.id).toBe("toy");
    expect(extractPluginBundle({ default: mod })?.manifest.id).toBe("toy");

    // Legacy ad-hoc `<id>Plugin` exports are NOT guessed implicitly
    expect(extractPluginBundle({ toyPlugin })).toBeNull();
  });

  test("validates and extracts PluginPackModule via createPluginPack() or default export", () => {
    const pack: PluginPack = {
      plugins: [toyPlugin()],
      presets: { fast: { config: { toy: { dealSize: 1 } } } },
      defaultPlugins: ["toy"],
    };
    expect(isPluginPack(pack)).toBe(true);
    expect(isPluginPack({ plugins: [null] })).toBe(false);
    expect(isPluginPack({ plugins: [toyPlugin()], defaultPlugins: [123] })).toBe(false);

    const mod: PluginPackModule = { createPluginPack: () => pack };
    expect(isPluginPackModule(mod)).toBe(true);
    const extracted = extractPluginPack(mod);
    expect(extracted?.plugins.map((p) => p.manifest.id)).toEqual(["toy"]);
    expect(extracted?.defaultPlugins).toEqual(["toy"]);
    expect(Object.keys(extracted?.presets ?? {})).toEqual(["fast"]);

    expect(extractPluginPack({ default: () => pack })?.plugins).toHaveLength(1);
    expect(extractPluginPack({ default: pack })?.plugins).toHaveLength(1);
    expect(extractPluginPack({ default: mod })?.plugins).toHaveLength(1);
    expect(extractPluginPack({ createPlugin: () => toyPlugin() })).toBeNull();
  });
});
