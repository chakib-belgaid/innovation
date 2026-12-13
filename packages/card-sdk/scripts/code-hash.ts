import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { computeSdkCodeHash } from "../src/tooling.ts";

const sdkRoot = join(import.meta.dir, "..");
const codeHash = computeSdkCodeHash(join(sdkRoot, "src"));
const output = join(sdkRoot, "src/code-hash.json");
const content = JSON.stringify({ codeHash }, null, 2) + "\n";

if (Bun.argv.includes("--check")) {
  let existing = "";
  try {
    existing = readFileSync(output, "utf8");
  } catch {
    existing = "";
  }
  if (existing !== content) {
    throw new Error("Stale card-sdk digest. Run bun run hash:card-sdk and commit packages/card-sdk/src/code-hash.json.");
  }
} else {
  writeFileSync(output, content);
}
