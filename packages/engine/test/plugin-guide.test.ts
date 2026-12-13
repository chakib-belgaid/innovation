import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DEFAULT_BUDGETS,
  hashData,
  isPluginPack,
  KERNEL_API_VERSION,
  loadRuleset,
  matchLegal,
  matchView,
  startMatch,
  submit,
  validateAction,
  type Action,
  type PluginPack,
} from "../src/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const GUIDE_PATH = join(REPO_ROOT, "docs/plugin-author-guide.md");
const ENGINE_RUN_PATH = join(REPO_ROOT, "packages/engine/src/run.ts");
const ENGINE_DATA_PATH = join(REPO_ROOT, "packages/engine/src/data.ts");

function parseSectionTableIds(markdown: string, sectionId: string): string[] {
  const marker = `<!-- GUIDE-SECTION: ${sectionId} -->`;
  const idx = markdown.indexOf(marker);
  if (idx === -1) throw new Error(`Missing guide marker: ${marker}`);
  const after = markdown.slice(idx + marker.length);
  const lines = after.split(/\r?\n/);
  const ids: string[] = [];
  let inTable = false;
  let seenSeparator = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!inTable) {
      if (line.startsWith("|")) inTable = true;
      continue;
    }
    if (!line.startsWith("|")) break;
    if (!seenSeparator) {
      if (/^\|[\s-:|]+\|$/.test(line)) seenSeparator = true;
      continue;
    }
    const firstCell = line.split("|")[1]?.trim() ?? "";
    const m = /^`([^`]+)`$/.exec(firstCell);
    if (!m) throw new Error(`Expected backticked identifier in section ${sectionId}, got: ${firstCell}`);
    ids.push(m[1]!);
  }
  return ids;
}

describe("Plugin-author guide parity and runnable standalone example", () => {
  const guide = readFileSync(GUIDE_PATH, "utf8");

  test("kernel-hooks table, DEFAULT_BUDGETS, KERNEL_API_VERSION, and ID patterns match @innovation/engine", () => {
    const engineRunSrc = readFileSync(ENGINE_RUN_PATH, "utf8");
    const kernelHookMatches = [...new Set([...engineRunSrc.matchAll(/\.hooks\.get\("([^"]+)"\)/g)].map((m) => m[1]!))].sort();
    expect(kernelHookMatches.length).toBeGreaterThan(0);
    const documented = parseSectionTableIds(guide, "kernel-hooks");
    expect(documented.length).toBe(new Set(documented).size);
    expect([...documented].sort()).toEqual(kernelHookMatches);

    expect(guide).toContain(`KERNEL_API_VERSION = "${KERNEL_API_VERSION}"`);
    for (const [key, value] of Object.entries(DEFAULT_BUDGETS)) {
      const formatted = value.toLocaleString("en-US").replaceAll(",", "_");
      expect(guide).toContain(`| \`${key}\` | \`${formatted}\` |`);
    }
    const dataSrc = readFileSync(ENGINE_DATA_PATH, "utf8");
    const pluginIdPat = /export const PLUGIN_ID_PATTERN = (\/[^;]+\/);/.exec(dataSrc)?.[1];
    const idPat = /export const ID_PATTERN = (\/[^;]+\/);/.exec(dataSrc)?.[1];
    expect(pluginIdPat).toBeDefined();
    expect(idPat).toBeDefined();
    expect(guide).toContain(`\`${pluginIdPat}\``);
    expect(guide).toContain(`\`${idPat}\``);
  });

  test("Section 7 standalone plugin & pack example loads, validates, and runs end-to-end", () => {
    const section7 = guide.slice(guide.indexOf("## 7."));
    const codeMatch = /```ts\n([\s\S]*?)```/.exec(section7);
    expect(codeMatch).not.toBeNull();
    const tsSource = codeMatch![1]!;

    const executableTs = tsSource
      .replace(/^import[\s\S]*?from\s+"@innovation\/engine";\s*/m, "")
      .replace(/export function /g, "function ");
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const jsBody = `${transpiler.transformSync(executableTs)}\nreturn createPluginPack();`;
    const factory = new Function("hashData", jsBody) as (h: typeof hashData) => PluginPack;
    const pack = factory(hashData);

    expect(isPluginPack(pack)).toBe(true);
    expect(pack.defaultPlugins).toEqual(["core"]);

    const rs = loadRuleset(pack.plugins, { match: { config: { discount: { discount: 3 } } } });
    expect(rs.modifiers.get("core.claimCost")?.map((m) => m.id)).toEqual(["discount.cost"]);

    let { match } = startMatch(rs, { matchId: "guide-demo", seats: ["alice", "bob"], seed: "guide-seed" });
    expect(validateAction(rs, match, { type: "bonus", seat: "alice" })).toMatchObject({
      ok: false,
      error: { code: "NO_SCORES_YET" },
    });

    const scored = submit(rs, match, { type: "score", seat: "alice" });
    expect(scored.outcome.status).toBe("committed");
    match = scored.match;

    const legal = matchLegal(rs, match, "alice") as Action[];
    expect(legal.some((a) => a.type === "bonus")).toBe(true);
    expect(validateAction(rs, match, { type: "bonus", seat: "alice" })).toEqual({ ok: true });

    const bonused = submit(rs, match, { type: "bonus", seat: "alice" });
    expect(bonused.outcome.status).toBe("committed");
    const view = matchView(rs, bonused.match, "alice");
    expect((view.store.points as Record<string, number>).alice).toBe(5);
    expect((view.store.scoresSeen as Record<string, number>).alice).toBe(1);
  });
});
