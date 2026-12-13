import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hashData } from "@innovation/engine";
import { CARD_SDK_CODE_HASH } from "./version.js";

/**
 * Collects every `.ts` file under `dir` in depth-first lexicographic order
 * with portable forward-slash relative paths prefixed by `prefix`.
 */
export function collectTsSourceFiles(
  dir: string,
  prefix = "",
  options: { exclude?: ReadonlySet<string> | readonly string[] } = {},
): Array<[string, string]> {
  const excluded =
    options.exclude === undefined
      ? null
      : options.exclude instanceof Set
        ? options.exclude
        : new Set(options.exclude);
  const files: Array<[string, string]> = [];
  const walk = (currentDir: string, relPrefix: string) => {
    const entries = readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const relative = relPrefix + entry.name;
      if (excluded?.has(relative)) continue;
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, relative + "/");
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        files.push([prefix + relative, readFileSync(fullPath, "utf8")]);
      }
    }
  };
  walk(dir, "");
  return files;
}

/** Files inside `packages/card-sdk/src/` excluded from the runtime digest (build-time tooling only). */
export const SDK_HASH_EXCLUDED_FILES: readonly string[] = ["tooling.ts"];

/** Computes the deterministic runtime digest of `@innovation/card-sdk/src`. */
export function computeSdkCodeHash(sdkSrcDir: string): string {
  const files = collectTsSourceFiles(sdkSrcDir, "card-sdk/", { exclude: SDK_HASH_EXCLUDED_FILES });
  if (files.length === 0) {
    throw new Error(`Cannot compute card-sdk digest from empty directory: ${sdkSrcDir}`);
  }
  return hashData(files);
}

/**
 * Computes a deterministic plugin `codeHash` that binds both the installed
 * `@innovation/card-sdk` runtime digest (`CARD_SDK_CODE_HASH`) and all `.ts`
 * sources under `pluginSrcDir` — without touching sibling filesystem paths.
 */
export function computePluginCodeHash(
  pluginSrcDir: string,
  pluginId: string,
  sdkCodeHash: string = CARD_SDK_CODE_HASH,
): string {
  if (!sdkCodeHash || sdkCodeHash.length === 0) {
    throw new Error("sdkCodeHash must be a non-empty string");
  }
  const pluginFiles = collectTsSourceFiles(pluginSrcDir, `${pluginId}/`);
  if (pluginFiles.length === 0) {
    throw new Error(`Cannot compute plugin digest for "${pluginId}" from empty directory: ${pluginSrcDir}`);
  }
  return hashData([["card-sdk#digest", sdkCodeHash], ...pluginFiles]);
}

export interface SyncPluginCodeHashOptions {
  /** Root directory of the plugin package (expects `src/` and writes `code-hash.json`). */
  pluginRoot: string;
  /** Plugin identifier used as prefix in the hashed file list. */
  pluginId: string;
  /** When true, throws if `code-hash.json` does not match the computed digest. */
  check?: boolean;
  /** Optional explicit SDK digest override; defaults to installed `CARD_SDK_CODE_HASH`. */
  sdkCodeHash?: string;
  /** Optional remediation command hint shown in `--check` failure messages. */
  hint?: string;
}

/** Writes or verifies `<pluginRoot>/code-hash.json` using `computePluginCodeHash`. */
export function syncPluginCodeHash(options: SyncPluginCodeHashOptions): string {
  const codeHash = computePluginCodeHash(join(options.pluginRoot, "src"), options.pluginId, options.sdkCodeHash);
  const output = join(options.pluginRoot, "code-hash.json");
  const content = JSON.stringify({ codeHash }, null, 2) + "\n";
  if (options.check) {
    let existing = "";
    try {
      existing = readFileSync(output, "utf8");
    } catch {
      existing = "";
    }
    if (existing !== content) {
      const hint = options.hint ?? `bun run hash:${options.pluginId}`;
      throw new Error(`Stale ${options.pluginId} plugin digest. Run ${hint} and commit code-hash.json.`);
    }
  } else {
    writeFileSync(output, content);
  }
  return codeHash;
}
