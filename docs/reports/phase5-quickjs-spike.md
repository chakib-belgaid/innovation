# Phase 5 QuickJS Go/No-Go Spike Report

- **Date:** 2026-12-11
- **Environment:** macOS arm64, Bun `1.3.14`, `quickjs-emscripten@0.32.0` (`@jitl/quickjs-wasmfile-release-sync@0.32.0`)
- **Script:** `scripts/spike-quickjs.ts`
- **Reproduce:** `bun add -d quickjs-emscripten@0.32.0 && bun run scripts/spike-quickjs.ts` (dependency removed from `package.json` after the No-Go verdict to keep the repo lean)
- **Overall Verdict:** **NO-GO** for `quickjs-emscripten@0.32.0` under Bun `1.3.14`

---

## Summary Table

| Gate | Pre-committed Threshold | Observed Result | Verdict |
|---|---|---|---|
| **1. Fuel determinism & uncatchable interrupts** | 0 interrupt-tick variance across 10 in-process + 3 subprocess runs (infinite loop, arithmetic loop, host-callback loop, recursion w/ `setMaxStackSize`, `try/catch/finally` swallow attempts) | 0 variance across all 8 cases; `InternalError: interrupted` uncatchable across `try/catch/finally`; `while (true) { ctx.seats(); }` stops deterministically at tick 10 | **PASS** |
| **2. Memory limit determinism (`setMemoryLimit`)** | Deterministic OOM fault for array, string-doubling, and object-graph allocations; `memory_used_size <= limit` (4 MB); WASM linear heap bloat <= 32 MB; zero module poisoning | **`malloc_usable_size unavailable`** in both `RELEASE_SYNC` and `DEBUG_SYNC`: 4 MB `setMemoryLimit` allowed 8.34 MB live allocations (`memory allocated` reported only 32 KB), and `array_alloc_oom` bloated shared WASM linear memory from **16 MB → 1,187.25 MB** (+1,171.25 MB, permanently unshrinkable) before hitting the WASM allocator ceiling | **FAIL** |
| **3. Realistic 705-card bundle latency (fresh VM per `Run`)** | Single `legal`/`project` p95 <= 10 ms; 10-decision O(decisions²) chain <= 150 ms; inspect sync/async WASM init & bytecode caching | Cold WASM boot `8.30 ms` (`getQuickJS()` async once, then `getQuickJSSync()` sync); **no bytecode serialization exposed** (`JS_WriteObject`/`JS_ReadObject` absent); 680 KB / 705-card fresh VM: `legal` p95 **20.13 ms**, `visibility` p95 **20.22 ms**, 10-decision chain **195.21 ms** max (vs `0.39 ms` p95 for a small pack and `0.06 ms` empty VM) | **FAIL** |
| **4. Re-entrancy, unwind & 1,000-cycle stability** | Clean synchronous cross-VM (`A → host → B → choose`, hostile `A` catching `ctx.op()`, `B` fuel exhaustion mid-op) & same-VM (`A → host → A`) unwind with 0 leaked handles; 1,000 VM cycles RSS delta (cycle 200→1000) < 20 MB | All 4 re-entrancy cases passed with 0 leaked handles (`runtime.dispose()` clean); 1,000 cycles completed in `81.92 ms` with `+0.11 MB` RSS delta after warmup | **PASS** |

---

## Detailed Measurements

### 1. WASM Boot & Sync Access
- `await getQuickJS()` cold boot: **8.30 ms**.
- `getQuickJSSync()` after one-time boot returns the identical `QuickJSWASMModule` synchronously (`syncAccessAfterBoot: true`).

### 2. Fuel Determinism & Interrupt Swallowing (`FUEL_LIMIT = 10`, `STACK_LIMIT = 256 KB`)
Each case executed 10× in-process + 3× in fresh `Bun.spawnSync` OS processes:

| Case | Ticks (all 13 runs) | Variance | Outcome |
|---|---|---|---|
| `infinite_loop` | `10` | `0` | `InternalError: interrupted` |
| `tight_arith_loop` | `10` | `0` | `InternalError: interrupted` |
| `host_callback_loop` (`while (true) { ctx.seats(); }`) | `10` | `0` | `InternalError: interrupted` |
| `deterministic_work` (`200,000` iters) | `41` | `0` | `ok: true` |
| `recursion_stack` (`setMaxStackSize(256 KB)`) | `1` | `0` | `InternalError: stack overflow` |
| `swallow_try_catch` | `10` | `0` | `InternalError: interrupted` (uncatchable) |
| `swallow_try_finally` | `10` | `0` | `InternalError: interrupted` (uncatchable) |
| `swallow_nested_loop` | `10` | `0` | `InternalError: interrupted` (uncatchable) |

### 3. Memory Limit Enforcement (`MEM_LIMIT_BYTES = 4 MB`) — Blocking Failure #1
Direct enforcement probe (`1,000 × new Array(1024).fill(1)` under `memoryLimitBytes: 4_194_304`):
- `rt.dumpMemoryUsage()` reported:
  - `malloc_usable_size unavailable` (verified identically on both `RELEASE_SYNC` and `DEBUG_SYNC`)
  - `memory allocated`: `32,120` bytes (`8.0 per block`) vs actual `memory used`: `8,342,418` bytes (~8.34 MB > 4 MB limit)
- Only single allocations exceeding `4 MB` (`"x".repeat(5 * 1024 * 1024)`, `new ArrayBuffer(20 * 1024 * 1024)`) were rejected immediately at `16 MB` WASM heap.
- Incremental allocation (`array_alloc_oom`) bypassed the 4 MB limit by ~300×, growing the shared Emscripten WASM linear memory from **16.00 MB → 1,187.25 MB** (+1,171.25 MB) before hitting Emscripten's WASM32 ceiling. Because WebAssembly linear memory cannot shrink, a single hostile plugin permanently bloats the host process by > 1.1 GB.
- `string_doubling_oom` (`s += s`) faulted deterministically at `InternalError: string too long` (`ticks: 1`) without bloating WASM heap.
- Post-OOM probe (`1 + 2`) succeeded cleanly (`3`) with zero WASM `RuntimeError: unreachable` or handle leaks.

### 4. Realistic 705-Card Bundle Latency — Blocking Failure #2
Synthetic bundle matching a large multi-expansion card pack's density (`705` cards, `680,914` bytes):
- `bytecodeSerializationExposed`: `false` (`quickjs-emscripten@0.32.0` exposes `QTS_bjson_encode`/`QTS_bjson_decode` binary JSON only, not `JS_WriteObject(JS_WRITE_OBJ_BYTECODE)` / `JS_ReadObject`).
- `freshVm705LegalMs` (40 runs): min `14.31 ms`, p50 `15.09 ms`, **p95 `20.13 ms`** (cap: `<= 10 ms`), max `20.69 ms`. At up to 11 `matchLegal` runs per committed command in a 5-player server match (`packages/server/src/service.ts:865-878`), this adds ~220 ms/command purely to re-parse JS.
- `freshVm705VisibilityMs` (40 runs): min `14.33 ms`, p50 `15.30 ms`, **p95 `20.22 ms`** (cap: `<= 10 ms`), max `22.61 ms`.
- `freshVm705Chain10Ms` (5 runs of 11 re-runs): min `179.18 ms`, p50 `189.36 ms`, **max `195.21 ms`** (cap: `<= 150 ms`).
- Diagnostics: empty fresh VM create/dispose is `0.06 ms` p95 and a small pack (`legal` + `visibility`) is `0.39 ms` p95 — confirming that re-parsing 680 KB of JS without bytecode caching causes > 97% of the latency.

### 5. Re-entrancy, Unwind & 1,000-Cycle Stability
- `crossVmNormalChoose` (`rtA → host.op → rtB → host.choose`): PASS, 0 leaked handles.
- `crossVmHostileCatch` (`rtA` catches `ctx.op()`): PASS, host abort flag preserved so kernel `raiseSwallowed()` traps it; 0 leaked handles.
- `crossVmGuestBFuel` (`rtB` exhausts fuel mid-nested-op): PASS, clean unwind through `rtA`; 0 leaked handles.
- `sameVmReentrancy` (`rtA → host.op → rtA` returning value `42`, then nested `choose`): PASS, 0 leaked handles.
- `1,000` consecutive fresh-VM create/eval/host-call/dispose cycles: `81.92 ms` total; RSS at cycle 200 = `1372.11 MB` → cycle 1,000 = `1372.22 MB` (`+0.11 MB` delta < 20 MB cap); WASM heap flat at `1187.25 MB`.

---

## Pivot Decision (§A12)

Do **not** ship a `quickjs-emscripten@0.32.0` runtime in Phase 5b.
- Keep kernel-counted budgets (`ops`, `calls`, `decisions`, `depth`, `cloneData` node cap), Phase 5a pre-sandbox channel hardening, host-supplied trust tiers, target-scoped default-deny grants, and the fail-closed `PluginBundle.source` contract.
- Re-open Phase 5b only when backed by a runtime that solves both blockers:
  1. **Custom QuickJS-NG WASM / native FFI binding** supplying custom `JSMallocFunctions` (tracking exact allocated byte totals independently of `malloc_usable_size`) **and** exposing `JS_WriteObject`/`JS_ReadObject` bytecode caching; **or**
  2. **Rust + Wasmtime host** (native deterministic instruction fuel + hard per-instance linear memory cap, per §A12).
