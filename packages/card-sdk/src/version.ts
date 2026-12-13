import { isApiCompatible } from "@innovation/engine";
import codeHashFile from "./code-hash.json";

/** Published semver of `@innovation/card-sdk`. */
export const CARD_SDK_VERSION = "0.2.0";

/** Semver contract version of the `@innovation/card-sdk` runtime surface. */
export const CARD_SDK_API_VERSION = "0.2.0";

/**
 * Deterministic SHA-256 digest of the sandbox-pure `@innovation/card-sdk`
 * runtime sources (`packages/card-sdk/src/*.ts`, excluding `tooling.ts`).
 * External plugin packages fold this constant into their own `codeHash` via
 * `@innovation/card-sdk/tooling` so SDK runtime edits always rotate `ruleset.hash`.
 */
export const CARD_SDK_CODE_HASH: string = codeHashFile.codeHash;

/** Checks a semver caret range (`^major.minor` or `^major.minor.patch`) against `CARD_SDK_API_VERSION`. */
export function isSdkApiCompatible(range: string): boolean {
  return isApiCompatible(range, CARD_SDK_API_VERSION);
}
