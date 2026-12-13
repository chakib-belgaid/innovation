import type { RngState } from "./types.js";

/**
 * Deterministic 256-bit ChaCha20 CSPRNG (RFC 8439) with a plain-JSON
 * serialisable state `{ key: number[8], counter: number }`.
 *
 * `seedToState()` derives the 256-bit key via SHA-256 of the seed so hidden
 * decks and opponent hands remain cryptographically unpredictable even after
 * observing arbitrarily many revealed cards (§A8).
 */

const CHACHA_CONSTANTS = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574] as const;
const ZERO_NONCE = [0, 0, 0] as const;
const UINT32_RANGE = 0x1_0000_0000;

function rotl32(v: number, bits: number): number {
  return ((v << bits) | (v >>> (32 - bits))) >>> 0;
}

function quarterRound(x: Uint32Array, a: number, b: number, c: number, d: number): void {
  x[a] = (x[a]! + x[b]!) >>> 0;
  x[d] = rotl32(x[d]! ^ x[a]!, 16);
  x[c] = (x[c]! + x[d]!) >>> 0;
  x[b] = rotl32(x[b]! ^ x[c]!, 12);
  x[a] = (x[a]! + x[b]!) >>> 0;
  x[d] = rotl32(x[d]! ^ x[a]!, 8);
  x[c] = (x[c]! + x[d]!) >>> 0;
  x[b] = rotl32(x[b]! ^ x[c]!, 7);
}

/**
 * Computes one 16-word (512-bit) RFC 8439 ChaCha20 block from an 8-word
 * little-endian key, 32-bit block counter, and 3-word nonce.
 */
export function chacha20Block(
  key: readonly number[],
  blockCounter: number,
  nonce: readonly [number, number, number] = ZERO_NONCE,
): Uint32Array {
  const initial = new Uint32Array(16);
  initial[0] = CHACHA_CONSTANTS[0];
  initial[1] = CHACHA_CONSTANTS[1];
  initial[2] = CHACHA_CONSTANTS[2];
  initial[3] = CHACHA_CONSTANTS[3];
  for (let i = 0; i < 8; i++) initial[4 + i] = (key[i] ?? 0) >>> 0;
  initial[12] = blockCounter >>> 0;
  initial[13] = nonce[0] >>> 0;
  initial[14] = nonce[1] >>> 0;
  initial[15] = nonce[2] >>> 0;

  const working = new Uint32Array(initial);
  for (let round = 0; round < 10; round++) {
    // Column rounds
    quarterRound(working, 0, 4, 8, 12);
    quarterRound(working, 1, 5, 9, 13);
    quarterRound(working, 2, 6, 10, 14);
    quarterRound(working, 3, 7, 11, 15);
    // Diagonal rounds
    quarterRound(working, 0, 5, 10, 15);
    quarterRound(working, 1, 6, 11, 12);
    quarterRound(working, 2, 7, 8, 13);
    quarterRound(working, 3, 4, 9, 14);
  }
  for (let i = 0; i < 16; i++) {
    working[i] = (working[i]! + initial[i]!) >>> 0;
  }
  return working;
}

export function seedToState(seed: string | number): RngState {
  const input = typeof seed === "number" ? `num:${seed}` : `str:${seed}`;
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(input);
  const digest = hasher.digest();
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const key: number[] = [];
  for (let i = 0; i < 8; i++) {
    key.push(view.getUint32(i * 4, true));
  }
  return { key, counter: 0 };
}

export function nextUint32(state: RngState): { value: number; nextState: RngState } {
  const blockCounter = Math.floor(state.counter / 16) >>> 0;
  const wordIndex = state.counter % 16;
  const block = chacha20Block(state.key, blockCounter);
  return {
    value: block[wordIndex]!,
    nextState: { key: [...state.key], counter: state.counter + 1 },
  };
}

/** Unbiased rejection-sampled integer in `[0, maxExclusive)` for `1 <= maxExclusive <= 2^32`. */
export function nextInt(state: RngState, maxExclusive: number): { value: number; nextState: RngState } {
  if (!Number.isInteger(maxExclusive) || maxExclusive <= 0 || maxExclusive > UINT32_RANGE) {
    throw new RangeError(`maxExclusive must be an integer in [1, ${UINT32_RANGE}], got ${maxExclusive}`);
  }
  const limit = UINT32_RANGE - (UINT32_RANGE % maxExclusive);
  let cur = state;
  for (;;) {
    const step = nextUint32(cur);
    cur = step.nextState;
    if (step.value < limit) {
      return { value: step.value % maxExclusive, nextState: cur };
    }
  }
}

/** Fisher–Yates from the end, consuming one rejection-sampled `nextInt` per position. */
export function shuffleDeterministic<T>(
  items: readonly T[],
  rngState: RngState,
): { items: T[]; nextState: RngState } {
  const out = [...items];
  let state = rngState;
  for (let i = out.length - 1; i > 0; i--) {
    const step = nextInt(state, i + 1);
    state = step.nextState;
    const j = step.value;
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return { items: out, nextState: state };
}
