import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const KERNEL_SRC = resolve(import.meta.dir, "../src");

/** Game-specific icon and set literals that must never appear in the game-agnostic kernel. */
const FORBIDDEN_ICONS = [
  "bonus",
  "bulb",
  "castle",
  "city",
  "clock",
  "crown",
  "echo",
  "factory",
  "flag",
  "food",
  "fountain",
  "hex",
  "junk",
  "leaf",
  "person",
  "plus",
  "splay_left",
  "splay_right",
  "splay_up",
  "unsplay",
  "uplift",
] as const;

const FORBIDDEN_SETS = ["base", "echoes", "figures", "cities", "artifacts", "unseen"] as const;

describe("kernel purity: packages/engine/src stays game-agnostic", () => {
  const sources = readdirSync(KERNEL_SRC)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => ({ file: f, text: readFileSync(join(KERNEL_SRC, f), "utf8") }));

  test("no card id, quoted game icon or set id, or expansion name appears in kernel source", () => {
    expect(sources.length).toBeGreaterThan(5);
    const hits: string[] = [];
    for (const { file, text } of sources) {
      for (const m of text.matchAll(/\b[A-Z]\d{3}\b/g)) {
        hits.push(`${file}: card id ${m[0]}`);
      }
      for (const word of [...FORBIDDEN_ICONS, ...FORBIDDEN_SETS]) {
        if (new RegExp(`["'\`]${word}["'\`]`).test(text)) {
          hits.push(`${file}: literal "${word}"`);
        }
      }
      for (const set of FORBIDDEN_SETS.filter((s) => s !== "base")) {
        if (new RegExp(`\\b${set}\\b`, "i").test(text)) {
          hits.push(`${file}: expansion ${set}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });
});
