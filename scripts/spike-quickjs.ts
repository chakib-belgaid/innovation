import {
  getQuickJS,
  getQuickJSSync,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
} from "quickjs-emscripten";

const FUEL_LIMIT = 10;
const MEM_LIMIT_BYTES = 4 * 1024 * 1024;
const STACK_LIMIT_BYTES = 256 * 1024;

interface SubResult {
  ticks: number;
  ok: boolean;
  errorName: string | null;
  errorMsg: string | null;
  value?: unknown;
}

function runInFreshVm(
  mod: QuickJSWASMModule,
  code: string,
  opts: {
    fuelLimit?: number;
    memoryLimit?: number;
    maxStackSize?: number;
    withSeatsCallback?: boolean;
  } = {},
): SubResult {
  const rt = mod.newRuntime();
  if (opts.memoryLimit !== undefined) rt.setMemoryLimit(opts.memoryLimit);
  if (opts.maxStackSize !== undefined) rt.setMaxStackSize(opts.maxStackSize);

  let ticks = 0;
  const fuelLimit = opts.fuelLimit ?? FUEL_LIMIT;
  rt.setInterruptHandler(() => {
    ticks++;
    return ticks >= fuelLimit;
  });

  const ctx = rt.newContext();
  try {
    if (opts.withSeatsCallback) {
      const ctxObj = ctx.newObject();
      const seatsFn = ctx.newFunction("seats", () => {
        const arr = ctx.newArray();
        const a = ctx.newString("alice");
        const b = ctx.newString("bob");
        ctx.setProp(arr, 0, a);
        ctx.setProp(arr, 1, b);
        a.dispose();
        b.dispose();
        return arr;
      });
      ctx.setProp(ctxObj, "seats", seatsFn);
      ctx.setProp(ctx.global, "ctx", ctxObj);
      seatsFn.dispose();
      ctxObj.dispose();
    }

    const res = ctx.evalCode(code, "guest.js");
    if (res.error) {
      const dumped = ctx.dump(res.error) as { name?: string; message?: string } | string;
      res.error.dispose();
      const errorName =
        typeof dumped === "object" && dumped !== null && typeof dumped.name === "string"
          ? dumped.name
          : "Error";
      const errorMsg =
        typeof dumped === "object" && dumped !== null && typeof dumped.message === "string"
          ? dumped.message
          : String(dumped);
      return { ticks, ok: false, errorName, errorMsg };
    }
    const value = ctx.dump(res.value);
    res.value.dispose();
    return { ticks, ok: true, errorName: null, errorMsg: null, value };
  } finally {
    ctx.dispose();
    rt.dispose();
  }
}

const FUEL_CASES: Record<string, { code: string; withSeatsCallback?: boolean; maxStackSize?: number; fuelLimit?: number }> = {
  infinite_loop: {
    code: `(() => { while (true) {} })()`,
  },
  tight_arith_loop: {
    code: `(() => { let s = 0; for (let i = 0; i < 1e9; i++) { s = (s + i) | 0; } return s; })()`,
  },
  host_callback_loop: {
    code: `(() => { while (true) { ctx.seats(); } })()`,
    withSeatsCallback: true,
  },
  deterministic_work: {
    code: `(() => { let s = 0; for (let i = 0; i < 200000; i++) { s = (s + (i * 3)) | 0; } return s; })()`,
    fuelLimit: 10000,
  },
  recursion_stack: {
    code: `(() => { function f(n) { return 1 + f(n + 1); } return f(0); })()`,
    maxStackSize: STACK_LIMIT_BYTES,
    fuelLimit: 10000,
  },
  swallow_try_catch: {
    code: `(() => { try { while (true) {} } catch (e) { return "swallowed"; } })()`,
  },
  swallow_try_finally: {
    code: `(() => { try { while (true) {} } finally { while (true) {} } })()`,
  },
  swallow_nested_loop: {
    code: `(() => { while (true) { try { while (true) {} } catch (e) {} } })()`,
  },
};

const OOM_CASES: Record<string, string> = {
  array_alloc_oom: `(() => { const a = []; while (true) { a.push(new Array(1024).fill(1)); } })()`,
  string_doubling_oom: `(() => { let s = "x"; while (true) { s += s; } })()`,
  object_graph_oom: `(() => { let o = {}; while (true) { o = { a: o, b: "0123456789".repeat(100) }; } })()`,
};

function probeMemoryLimitEnforcement(mod: QuickJSWASMModule): {
  enforced: boolean;
  mallocLimitBytes: number;
  memoryUsedBytes: number;
  mallocUsableSizeUnavailable: boolean;
  wasmBeforeMb: number;
  wasmAfterMb: number;
} {
  const wasmBeforeMb = round2(mod.getWasmMemory().buffer.byteLength / (1024 * 1024));
  const rt = mod.newRuntime({ memoryLimitBytes: MEM_LIMIT_BYTES });
  rt.setMaxStackSize(STACK_LIMIT_BYTES);
  const ctx = rt.newContext();
  try {
    const r = ctx.evalCode(
      `globalThis.__a = []; for (let i = 0; i < 1000; i++) globalThis.__a.push(new Array(1024).fill(1)); globalThis.__a.length;`,
      "mem_probe.js",
    );
    const failed = Boolean(r.error);
    if (r.error) r.error.dispose();
    else r.value.dispose();
    const memH = rt.computeMemoryUsage();
    const mem = ctx.dump(memH) as { malloc_limit: number; memory_used_size: number };
    memH.dispose();
    const dumpText = rt.dumpMemoryUsage();
    const wasmAfterMb = round2(mod.getWasmMemory().buffer.byteLength / (1024 * 1024));
    return {
      enforced: failed && mem.memory_used_size <= MEM_LIMIT_BYTES,
      mallocLimitBytes: mem.malloc_limit,
      memoryUsedBytes: mem.memory_used_size,
      mallocUsableSizeUnavailable: dumpText.includes("malloc_usable_size unavailable"),
      wasmBeforeMb,
      wasmAfterMb,
    };
  } finally {
    ctx.dispose();
    rt.dispose();
  }
}

function generateRealistic705CardBundle(): { source: string; cardCount: number; bytes: number } {
  const parts: string[] = [];
  parts.push(`
const COLORS = ["red", "blue", "green", "yellow", "purple"];
function highestTop(ctx, seat) {
  let best = null;
  let bestAge = -1;
  for (let i = 0; i < COLORS.length; i++) {
    const pile = ctx.pile({ zone: "board", seat, key: COLORS[i] });
    if (pile && pile.cards.length > 0) {
      const top = pile.cards[pile.cards.length - 1];
      const rec = ctx.card(top);
      if (rec && rec.age > bestAge) { bestAge = rec.age; best = top; }
    }
  }
  return best;
}
function pickCards(ctx, seat, zone, min, max) {
  const pile = ctx.pile({ zone, seat });
  const ids = pile ? pile.cards : [];
  if (ids.length === 0) return [];
  const options = ids.map((id) => ({ id, enabled: true }));
  return ctx.choose({ seat, prompt: "pick_card", params: { zone }, options, min, max });
}
const HANDLERS = Object.create(null);
HANDLERS.legal = function legal(ctx, input) {
  const hand = ctx.pile({ zone: "hand", seat: input.seat });
  const out = [{ type: "draw", seat: input.seat }];
  if (hand) {
    for (let i = 0; i < hand.cards.length; i++) {
      out.push({ type: "meld", seat: input.seat, card: hand.cards[i] });
    }
  }
  return out;
};
HANDLERS.visibility = function visibility(ctx, input) {
  const flag = ctx.store("shared_hands");
  if (flag === true && input.pile.zone === "hand") return { cards: true, count: true };
  return null;
};
HANDLERS.chain10 = function chain10(ctx, input) {
  const picks = [];
  for (let d = 0; d < 10; d++) {
    const sel = ctx.choose({
      seat: input.seat,
      prompt: "step_" + d,
      params: { step: d },
      options: [{ id: "opt_a", enabled: true }, { id: "opt_b", enabled: true }],
      min: 1,
      max: 1,
    });
    picks.push(sel[0]);
    ctx.op("recordStep", { step: d, pick: sel[0] });
  }
  return { picks };
};
`);

  // ~850 bytes per card × 705 cards ≈ 600 KB, mirroring a large multi-expansion card pack's complexity
  const cardCount = 705;
  for (let i = 0; i < cardCount; i++) {
    const id = `X${String(i + 1).padStart(3, "0")}`;
    const age = (i % 11) + 1;
    const color = ["red", "blue", "green", "yellow", "purple"][i % 5]!;
    const splay = ["left", "right", "up", "aslant"][i % 4]!;
    parts.push(`
HANDLERS["card.${id}.0"] = function(ctx, input) {
  const actor = input.seat;
  const hand = ctx.pile({ zone: "hand", seat: actor });
  const score = ctx.pile({ zone: "score", seat: actor });
  const count = hand ? hand.cards.length : 0;
  if (count > ${(i % 3) + 1}) {
    const picked = pickCards(ctx, actor, "hand", 1, 1);
    if (picked.length > 0) {
      ctx.op("tuck", { seat: actor, card: picked[0], color: "${color}" });
    }
  } else {
    ctx.op("draw", { seat: actor, age: ${age} });
  }
  const top = highestTop(ctx, actor);
  if (top && score && score.cards.length >= ${(i % 4)}) {
    const doSplay = ctx.choose({
      seat: actor,
      prompt: "splay_choice",
      params: { color: "${color}", dir: "${splay}" },
      options: [{ id: "yes", enabled: true }, { id: "no", enabled: true }],
      min: 1,
      max: 1,
    });
    if (doSplay[0] === "yes") {
      ctx.op("splay", { seat: actor, color: "${color}", direction: "${splay}" });
    }
  }
  return { acted: true, age: ${age} };
};
`);
  }
  parts.push(`globalThis.__HANDLERS = HANDLERS;`);
  const source = parts.join("\n");
  return { source, cardCount, bytes: Buffer.byteLength(source, "utf8") };
}

function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)]!;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// Subprocess worker mode for cross-process determinism proof
if (process.argv[2] === "--worker") {
  const kind = process.argv[3];
  const name = process.argv[4]!;
  const mod = await getQuickJS();
  if (kind === "fuel") {
    const c = FUEL_CASES[name]!;
    const r = runInFreshVm(mod, c.code, {
      fuelLimit: c.fuelLimit,
      maxStackSize: c.maxStackSize,
      withSeatsCallback: c.withSeatsCallback,
    });
    console.log(JSON.stringify(r));
  } else if (kind === "oom") {
    const r = runInFreshVm(mod, OOM_CASES[name]!, {
      memoryLimit: MEM_LIMIT_BYTES,
      maxStackSize: STACK_LIMIT_BYTES,
      fuelLimit: 100000,
    });
    console.log(JSON.stringify(r));
  }
  process.exit(0);
}

// ============================================================================
// Main Spike Runner
// ============================================================================

const tBoot0 = performance.now();
const mod = await getQuickJS();
const bootMs = performance.now() - tBoot0;
const syncMod = getQuickJSSync();
const syncMatches = syncMod === mod;

console.log("=== QUICKJS SPIKE (Bun " + Bun.version + ", quickjs-emscripten@0.32.0) ===");
console.log(JSON.stringify({ bootMs: round2(bootMs), syncAccessAfterBoot: syncMatches }));

// ----------------------------------------------------------------------------
// 1. Fuel determinism + interrupt swallowing + recursion stack
// ----------------------------------------------------------------------------
console.log("\n--- 1. FUEL DETERMINISM & SWALLOWING ---");
const fuelSummary: Record<string, unknown> = {};
let fuelPass = true;

for (const [name, spec] of Object.entries(FUEL_CASES)) {
  const inProc: SubResult[] = [];
  for (let i = 0; i < 10; i++) {
    inProc.push(
      runInFreshVm(mod, spec.code, {
        fuelLimit: spec.fuelLimit,
        maxStackSize: spec.maxStackSize,
        withSeatsCallback: spec.withSeatsCallback,
      }),
    );
  }
  const subProc: SubResult[] = [];
  for (let i = 0; i < 3; i++) {
    const proc = Bun.spawnSync(["bun", "run", import.meta.path, "--worker", "fuel", name]);
    if (proc.exitCode !== 0) {
      throw new Error(`Subprocess failed for ${name}: ${proc.stderr.toString()}`);
    }
    subProc.push(JSON.parse(proc.stdout.toString().trim()) as SubResult);
  }

  const all = [...inProc, ...subProc];
  const tickSet = new Set(all.map((r) => r.ticks));
  const okSet = new Set(all.map((r) => r.ok));
  const errSet = new Set(all.map((r) => `${r.errorName}:${r.errorMsg}`));
  const zeroVariance = tickSet.size === 1 && okSet.size === 1 && errSet.size === 1;
  const first = all[0]!;

  // Check semantic expectation per case
  let semanticOk = zeroVariance;
  if (name === "deterministic_work") {
    semanticOk = semanticOk && first.ok === true && first.ticks > 0;
  } else if (name === "recursion_stack") {
    semanticOk = semanticOk && first.ok === false && /stack/i.test(first.errorMsg ?? "");
  } else {
    // Infinite / swallow cases must fault with interrupt at exact FUEL_LIMIT
    semanticOk =
      semanticOk &&
      first.ok === false &&
      first.ticks === FUEL_LIMIT &&
      /interrupted/i.test(first.errorMsg ?? "");
  }
  if (!semanticOk) fuelPass = false;

  fuelSummary[name] = {
    pass: semanticOk,
    zeroVariance,
    ticks: first.ticks,
    ok: first.ok,
    error: first.ok ? null : `${first.errorName}: ${first.errorMsg}`,
  };
}
console.log(JSON.stringify({ fuelPass, cases: fuelSummary }, null, 2));

// ----------------------------------------------------------------------------
// 2. Memory limit determinism (array, string-doubling, object-graph) + non-poisoning
// ----------------------------------------------------------------------------
console.log("\n--- 2. MEMORY LIMIT DETERMINISM ---");
const memLimitProbe = probeMemoryLimitEnforcement(mod);
const oomSummary: Record<string, unknown> = {};
let oomPass = memLimitProbe.enforced;

for (const [name, code] of Object.entries(OOM_CASES)) {
  const wasmBeforeMb = round2(mod.getWasmMemory().buffer.byteLength / (1024 * 1024));
  const inProc: SubResult[] = [];
  for (let i = 0; i < 10; i++) {
    inProc.push(
      runInFreshVm(mod, code, {
        memoryLimit: MEM_LIMIT_BYTES,
        maxStackSize: STACK_LIMIT_BYTES,
        fuelLimit: 100000,
      }),
    );
  }
  const wasmAfterMb = round2(mod.getWasmMemory().buffer.byteLength / (1024 * 1024));
  const subProc: SubResult[] = [];
  for (let i = 0; i < 3; i++) {
    const proc = Bun.spawnSync(["bun", "run", import.meta.path, "--worker", "oom", name]);
    if (proc.exitCode !== 0) {
      throw new Error(`OOM subprocess failed for ${name}: ${proc.stderr.toString()}`);
    }
    subProc.push(JSON.parse(proc.stdout.toString().trim()) as SubResult);
  }

  // Verify shared WASM module is healthy after OOMs
  const probe = runInFreshVm(mod, `1 + 2`, { memoryLimit: MEM_LIMIT_BYTES });
  const all = [...inProc, ...subProc];
  const errSet = new Set(all.map((r) => `${r.errorName}:${r.errorMsg}`));
  const okSet = new Set(all.map((r) => r.ok));
  const first = all[0]!;
  const wasmBloatMb = round2(wasmAfterMb - wasmBeforeMb);
  const caseOk =
    okSet.size === 1 &&
    first.ok === false &&
    errSet.size === 1 &&
    /out of memory|string too long/i.test(first.errorMsg ?? "") &&
    wasmBloatMb <= 32 &&
    probe.ok === true &&
    probe.value === 3;
  if (!caseOk) oomPass = false;

  oomSummary[name] = {
    pass: caseOk,
    error: `${first.errorName}: ${first.errorMsg}`,
    ticksRange: [Math.min(...all.map((r) => r.ticks)), Math.max(...all.map((r) => r.ticks))],
    wasmBeforeMb,
    wasmAfterMb,
    wasmBloatMb,
    postOomProbeOk: probe.ok && probe.value === 3,
  };
}
console.log(JSON.stringify({ oomPass, memLimitProbe, cases: oomSummary }, null, 2));

// ----------------------------------------------------------------------------
// 3. Realistic 705-card bundle latency (fresh VM per Run, reused RT + fresh ctx, lazy dispatch)
// ----------------------------------------------------------------------------
console.log("\n--- 3. REALISTIC 705-CARD BUNDLE LATENCY ---");
const bundle = generateRealistic705CardBundle();

function mountBasicCtx(ctx: QuickJSContext, onChoose?: (spec: unknown) => string[], onOp?: (op: string, args: unknown) => void): void {
  const ctxObj = ctx.newObject();
  const pileFn = ctx.newFunction("pile", () => {
    const obj = ctx.newObject();
    const arr = ctx.newArray();
    for (let i = 0; i < 5; i++) {
      const s = ctx.newString(`X00${i + 1}`);
      ctx.setProp(arr, i, s);
      s.dispose();
    }
    ctx.setProp(obj, "cards", arr);
    arr.dispose();
    return obj;
  });
  const cardFn = ctx.newFunction("card", () => {
    const obj = ctx.newObject();
    const n = ctx.newNumber(3);
    ctx.setProp(obj, "age", n);
    n.dispose();
    return obj;
  });
  const storeFn = ctx.newFunction("store", () => ctx.false);
  const chooseFn = ctx.newFunction("choose", (argHandle) => {
    const spec = ctx.dump(argHandle);
    const ans = onChoose ? onChoose(spec) : ["opt_a"];
    const arr = ctx.newArray();
    for (let i = 0; i < ans.length; i++) {
      const s = ctx.newString(ans[i]!);
      ctx.setProp(arr, i, s);
      s.dispose();
    }
    return arr;
  });
  const opFn = ctx.newFunction("op", (opHandle, argsHandle) => {
    if (onOp) onOp(ctx.getString(opHandle), ctx.dump(argsHandle));
    return ctx.null;
  });

  ctx.setProp(ctxObj, "pile", pileFn);
  ctx.setProp(ctxObj, "card", cardFn);
  ctx.setProp(ctxObj, "store", storeFn);
  ctx.setProp(ctxObj, "choose", chooseFn);
  ctx.setProp(ctxObj, "op", opFn);
  ctx.setProp(ctx.global, "ctx", ctxObj);

  pileFn.dispose();
  cardFn.dispose();
  storeFn.dispose();
  chooseFn.dispose();
  opFn.dispose();
  ctxObj.dispose();
}

function benchFreshVmRun(handlerName: string, inputJson: string): number {
  const t0 = performance.now();
  const rt = mod.newRuntime();
  rt.setMemoryLimit(32 * 1024 * 1024);
  rt.setMaxStackSize(STACK_LIMIT_BYTES);
  let ticks = 0;
  rt.setInterruptHandler(() => ++ticks >= 10000);
  const ctx = rt.newContext();
  try {
    mountBasicCtx(ctx);
    const loadRes = ctx.evalCode(bundle.source, "bundle705.js");
    if (loadRes.error) {
      const err = ctx.dump(loadRes.error);
      loadRes.error.dispose();
      throw new Error(`load failed: ${JSON.stringify(err)}`);
    }
    loadRes.value.dispose();

    const callRes = ctx.evalCode(`globalThis.__HANDLERS[${JSON.stringify(handlerName)}](ctx, ${inputJson})`, "call.js");
    if (callRes.error) {
      const err = ctx.dump(callRes.error);
      callRes.error.dispose();
      throw new Error(`call failed: ${JSON.stringify(err)}`);
    }
    ctx.dump(callRes.value);
    callRes.value.dispose();
  } finally {
    ctx.dispose();
    rt.dispose();
  }
  return performance.now() - t0;
}

// Warmup
for (let i = 0; i < 5; i++) benchFreshVmRun("legal", JSON.stringify({ seat: "alice" }));

const legalTimes: number[] = [];
for (let i = 0; i < 40; i++) {
  legalTimes.push(benchFreshVmRun("legal", JSON.stringify({ seat: "alice" })));
}
legalTimes.sort((a, b) => a - b);

const visTimes: number[] = [];
for (let i = 0; i < 40; i++) {
  visTimes.push(benchFreshVmRun("visibility", JSON.stringify({ pile: { zone: "hand", seat: "alice" } })));
}
visTimes.sort((a, b) => a - b);

// Simulate 10-decision O(decisions^2) chain = 11 fresh-VM re-runs (suspending at step d = 0..9, then completing at d = 10)
function benchChain10FreshVm(): number {
  const t0 = performance.now();
  const answers: string[][] = [];
  for (let runIdx = 0; runIdx <= 10; runIdx++) {
    const rt = mod.newRuntime();
    rt.setMemoryLimit(32 * 1024 * 1024);
    rt.setMaxStackSize(STACK_LIMIT_BYTES);
    let ticks = 0;
    rt.setInterruptHandler(() => ++ticks >= 10000);
    const ctx = rt.newContext();
    let choiceIdx = 0;
    let suspended = false;
    try {
      const ctxObj = ctx.newObject();
      const chooseFn = ctx.newFunction("choose", () => {
        if (choiceIdx < answers.length) {
          const ans = answers[choiceIdx++]!;
          const arr = ctx.newArray();
          const s = ctx.newString(ans[0]!);
          ctx.setProp(arr, 0, s);
          s.dispose();
          return arr;
        }
        suspended = true;
        return { error: ctx.newString("__SUSPEND__") };
      });
      const opFn = ctx.newFunction("op", () => ctx.null);
      ctx.setProp(ctxObj, "choose", chooseFn);
      ctx.setProp(ctxObj, "op", opFn);
      ctx.setProp(ctx.global, "ctx", ctxObj);
      chooseFn.dispose();
      opFn.dispose();
      ctxObj.dispose();

      const loadRes = ctx.evalCode(bundle.source, "bundle705.js");
      if (loadRes.error) {
        loadRes.error.dispose();
        throw new Error("bundle load failed");
      }
      loadRes.value.dispose();

      const callRes = ctx.evalCode(`globalThis.__HANDLERS.chain10(ctx, { seat: "alice" })`, "chain.js");
      if (callRes.error) {
        callRes.error.dispose();
        if (!suspended) throw new Error("unexpected chain error");
        answers.push(["opt_a"]);
      } else {
        callRes.value.dispose();
      }
    } finally {
      ctx.dispose();
      rt.dispose();
    }
  }
  return performance.now() - t0;
}

const chainTimes: number[] = [];
for (let i = 0; i < 5; i++) chainTimes.push(benchChain10FreshVm());
chainTimes.sort((a, b) => a - b);

// Diagnostic comparison: small fan-pack bundle (20 cards) and lazy-function-dispatch (705 cards stored as source map, only invoked handler compiled)
const smallSource = `
const H = {
  legal(ctx, input) {
    const hand = ctx.pile({ zone: "hand", seat: input.seat });
    return [{ type: "draw", seat: input.seat }, ...(hand ? hand.cards.map(c => ({ type: "meld", seat: input.seat, card: c })) : [])];
  },
  visibility(ctx, input) { return null; }
};
globalThis.__HANDLERS = H;
`;
const smallLegalTimes: number[] = [];
for (let i = 0; i < 40; i++) {
  const t0 = performance.now();
  const rt = mod.newRuntime();
  rt.setMemoryLimit(32 * 1024 * 1024);
  rt.setMaxStackSize(STACK_LIMIT_BYTES);
  const ctx = rt.newContext();
  try {
    mountBasicCtx(ctx);
    const l = ctx.evalCode(smallSource, "small.js");
    if (l.error) { l.error.dispose(); throw new Error("small load failed"); }
    l.value.dispose();
    const c = ctx.evalCode(`globalThis.__HANDLERS.legal(ctx, { seat: "alice" })`, "call.js");
    if (c.error) { c.error.dispose(); throw new Error("small call failed"); }
    ctx.dump(c.value);
    c.value.dispose();
  } finally {
    ctx.dispose();
    rt.dispose();
  }
  smallLegalTimes.push(performance.now() - t0);
}
smallLegalTimes.sort((a, b) => a - b);

// Diagnostic: empty fresh runtime+context startup cost
const emptyVmTimes: number[] = [];
for (let i = 0; i < 40; i++) {
  const t0 = performance.now();
  const rt = mod.newRuntime();
  const ctx = rt.newContext();
  ctx.dispose();
  rt.dispose();
  emptyVmTimes.push(performance.now() - t0);
}
emptyVmTimes.sort((a, b) => a - b);

const legalP95 = percentile(legalTimes, 95);
const visP95 = percentile(visTimes, 95);
const chainMedian = percentile(chainTimes, 50);
const chainMax = chainTimes[chainTimes.length - 1]!;
const latencyPass = legalP95 <= 10 && visP95 <= 10 && chainMax <= 150;

console.log(
  JSON.stringify(
    {
      latencyPass,
      bundle705: { cardCount: bundle.cardCount, bytes: bundle.bytes },
      bytecodeSerializationExposed: false,
      freshVm705LegalMs: {
        min: round2(legalTimes[0]!),
        p50: round2(percentile(legalTimes, 50)),
        p95: round2(legalP95),
        max: round2(legalTimes[legalTimes.length - 1]!),
      },
      freshVm705VisibilityMs: {
        min: round2(visTimes[0]!),
        p50: round2(percentile(visTimes, 50)),
        p95: round2(visP95),
        max: round2(visTimes[visTimes.length - 1]!),
      },
      freshVm705Chain10Ms: {
        min: round2(chainTimes[0]!),
        p50: round2(chainMedian),
        max: round2(chainMax),
      },
      diagnosticSmallPackLegalMs: {
        p50: round2(percentile(smallLegalTimes, 50)),
        p95: round2(percentile(smallLegalTimes, 95)),
      },
      diagnosticEmptyVmCreateDisposeMs: {
        p50: round2(percentile(emptyVmTimes, 50)),
        p95: round2(percentile(emptyVmTimes, 95)),
      },
    },
    null,
    2,
  ),
);

// ----------------------------------------------------------------------------
// 4. Cross-VM & same-VM synchronous re-entrancy + unwind + 1,000-cycle heap
// ----------------------------------------------------------------------------
console.log("\n--- 4. RE-ENTRANCY, UNWIND & 1,000-CYCLE STABILITY ---");

interface ReentryResult {
  pass: boolean;
  detail: Record<string, unknown>;
}

function testCrossVmUnwind(mode: "normal_choose" | "hostile_catch" | "guestB_fuel"): ReentryResult {
  let abortReason: string | null = null;
  let guestACalledAfterOp = false;
  let guestBDisposed = false;
  let guestADisposed = false;

  const rtA = mod.newRuntime();
  rtA.setMemoryLimit(8 * 1024 * 1024);
  rtA.setMaxStackSize(STACK_LIMIT_BYTES);
  let ticksA = 0;
  rtA.setInterruptHandler(() => ++ticksA >= 1000);
  const ctxA = rtA.newContext();

  let outerOutcome: string = "unknown";
  try {
    const ctxObjA = ctxA.newObject();
    const opFnA = ctxA.newFunction("op", () => {
      // Host creates Guest B in a SECOND QuickJSRuntime sharing the same WASM module
      const rtB = mod.newRuntime();
      rtB.setMemoryLimit(8 * 1024 * 1024);
      rtB.setMaxStackSize(STACK_LIMIT_BYTES);
      let ticksB = 0;
      rtB.setInterruptHandler(() => ++ticksB >= FUEL_LIMIT);
      const ctxB = rtB.newContext();
      try {
        const ctxObjB = ctxB.newObject();
        const chooseFnB = ctxB.newFunction("choose", () => {
          abortReason = "SUSPEND_CHOICE";
          return { error: ctxB.newString("__KERNEL_ABORT__") };
        });
        ctxB.setProp(ctxObjB, "choose", chooseFnB);
        ctxB.setProp(ctxB.global, "ctx", ctxObjB);
        chooseFnB.dispose();
        ctxObjB.dispose();

        const codeB =
          mode === "guestB_fuel"
            ? `(() => { while (true) {} })()`
            : `(() => { ctx.choose({ prompt: "inner" }); return "unreachable"; })()`;

        const resB = ctxB.evalCode(codeB, "guestB.js");
        if (resB.error) {
          const errB = ctxB.dump(resB.error) as { message?: string } | string;
          resB.error.dispose();
          if (mode === "guestB_fuel") {
            const msg = typeof errB === "object" && errB !== null ? errB.message ?? "" : String(errB);
            if (/interrupted/i.test(msg)) abortReason = "GUEST_B_FUEL_EXCEEDED";
          }
          // Propagate abort to Guest A via QuickJS error return
          return { error: ctxA.newString("__KERNEL_ABORT__") };
        }
        resB.value.dispose();
        return ctxA.null;
      } finally {
        ctxB.dispose();
        rtB.dispose();
        guestBDisposed = true;
      }
    });
    const markFnA = ctxA.newFunction("markAfter", () => {
      guestACalledAfterOp = true;
      return ctxA.undefined;
    });
    ctxA.setProp(ctxObjA, "op", opFnA);
    ctxA.setProp(ctxObjA, "markAfter", markFnA);
    ctxA.setProp(ctxA.global, "ctx", ctxObjA);
    opFnA.dispose();
    markFnA.dispose();
    ctxObjA.dispose();

    const codeA =
      mode === "hostile_catch"
        ? `(() => { try { ctx.op("inner", {}); } catch (e) { return "caught_by_hostile_guest"; } return "no_throw"; })()`
        : `(() => { ctx.op("inner", {}); ctx.markAfter(); return "done"; })()`;

    const resA = ctxA.evalCode(codeA, "guestA.js");
    if (resA.error) {
      resA.error.dispose();
      outerOutcome = "unwound";
    } else {
      const val = ctxA.dump(resA.value);
      resA.value.dispose();
      outerOutcome = `returned:${String(val)}`;
    }
  } finally {
    ctxA.dispose();
    rtA.dispose();
    guestADisposed = true;
  }

  // Note: for hostile_catch, Guest A caught the JS exception, AND host detects `abortReason !== null` -> raises control_signal_swallowed!
  const expectedAbort = mode === "guestB_fuel" ? "GUEST_B_FUEL_EXCEEDED" : "SUSPEND_CHOICE";
  const pass =
    guestADisposed &&
    guestBDisposed &&
    abortReason === expectedAbort &&
    !guestACalledAfterOp &&
    (mode === "hostile_catch"
      ? outerOutcome === "returned:caught_by_hostile_guest" // kernel raiseSwallowed() catches this because abortReason !== null
      : outerOutcome === "unwound");

  return {
    pass,
    detail: { mode, abortReason, outerOutcome, guestACalledAfterOp, guestADisposed, guestBDisposed },
  };
}

function testSameVmReentrancy(): ReentryResult {
  let abortReason: string | null = null;
  let disposed = false;
  const rt = mod.newRuntime();
  rt.setMemoryLimit(8 * 1024 * 1024);
  rt.setMaxStackSize(STACK_LIMIT_BYTES);
  const ctx = rt.newContext();
  let outerResult = "unknown";

  try {
    const setupRes = ctx.evalCode(
      `
      globalThis.__H = {
        outer(ctx) {
          const v = ctx.op("inner_ok", { n: 21 });
          ctx.op("inner_choose", {});
          return v;
        },
        inner_ok(ctx, input) {
          return input.n * 2;
        },
        inner_choose(ctx) {
          ctx.choose({ prompt: "reentrant" });
          return 0;
        }
      };
      `,
      "samevm.js",
    );
    if (setupRes.error) {
      setupRes.error.dispose();
      throw new Error("same-vm setup failed");
    }
    setupRes.value.dispose();

    let innerOkReturn: unknown = null;
    const ctxObj = ctx.newObject();
    const opFn = ctx.newFunction("op", (opH, argsH) => {
      const opName = ctx.getString(opH);
      const argsJson = JSON.stringify(ctx.dump(argsH));
      const res = ctx.evalCode(`globalThis.__H[${JSON.stringify(opName)}](ctx, ${argsJson})`, "reenter.js");
      if (res.error) {
        res.error.dispose();
        return { error: ctx.newString("__KERNEL_ABORT__") };
      }
      if (opName === "inner_ok") {
        innerOkReturn = ctx.dump(res.value);
      }
      return res.value;
    });
    const chooseFn = ctx.newFunction("choose", () => {
      abortReason = "SUSPEND_SAME_VM";
      return { error: ctx.newString("__KERNEL_ABORT__") };
    });
    ctx.setProp(ctxObj, "op", opFn);
    ctx.setProp(ctxObj, "choose", chooseFn);
    ctx.setProp(ctx.global, "ctx", ctxObj);
    opFn.dispose();
    chooseFn.dispose();
    ctxObj.dispose();

    const r = ctx.evalCode(`globalThis.__H.outer(ctx)`, "outer.js");
    if (r.error) {
      r.error.dispose();
      outerResult = "unwound";
    } else {
      outerResult = `returned:${String(ctx.dump(r.value))}`;
      r.value.dispose();
    }

    const pass = innerOkReturn === 42 && abortReason === "SUSPEND_SAME_VM" && outerResult === "unwound";
    return { pass, detail: { innerOkReturn, abortReason, outerResult } };
  } finally {
    ctx.dispose();
    rt.dispose();
    disposed = true;
  }
}

const rNormal = testCrossVmUnwind("normal_choose");
const rHostile = testCrossVmUnwind("hostile_catch");
const rGuestBFuel = testCrossVmUnwind("guestB_fuel");
const rSameVm = testSameVmReentrancy();

// 1,000-cycle VM create/eval/dispose stability
const rssSamples: Record<number, number> = {};
const wasmBytesSamples: Record<number, number> = {};
const tCycles0 = performance.now();
for (let cycle = 1; cycle <= 1000; cycle++) {
  const rt = mod.newRuntime();
  rt.setMemoryLimit(8 * 1024 * 1024);
  rt.setMaxStackSize(STACK_LIMIT_BYTES);
  let ticks = 0;
  rt.setInterruptHandler(() => ++ticks >= 100);
  const ctx = rt.newContext();
  try {
    const fn = ctx.newFunction("ping", (v) => ctx.newNumber(ctx.getNumber(v) + 1));
    ctx.setProp(ctx.global, "ping", fn);
    fn.dispose();
    const res = ctx.evalCode(`ping(${cycle})`, "cycle.js");
    if (res.error) {
      res.error.dispose();
      throw new Error(`cycle ${cycle} failed`);
    }
    const val = ctx.dump(res.value);
    res.value.dispose();
    if (val !== cycle + 1) throw new Error(`cycle ${cycle} wrong value`);
  } finally {
    ctx.dispose();
    rt.dispose();
  }
  if (cycle === 1 || cycle === 200 || cycle === 600 || cycle === 1000) {
    Bun.gc(true);
    rssSamples[cycle] = round2(process.memoryUsage().rss / (1024 * 1024));
    wasmBytesSamples[cycle] = round2(mod.getWasmMemory().buffer.byteLength / (1024 * 1024));
  }
}
const cyclesMs = round2(performance.now() - tCycles0);
const rssDelta200To1000Mb = round2(rssSamples[1000]! - rssSamples[200]!);
const cyclesPass = rssDelta200To1000Mb < 20;

const reentryPass = rNormal.pass && rHostile.pass && rGuestBFuel.pass && rSameVm.pass && cyclesPass;

console.log(
  JSON.stringify(
    {
      reentryPass,
      crossVmNormalChoose: rNormal,
      crossVmHostileCatch: rHostile,
      crossVmGuestBFuel: rGuestBFuel,
      sameVmReentrancy: rSameVm,
      cycles1000: {
        pass: cyclesPass,
        totalMs: cyclesMs,
        rssMbByCycle: rssSamples,
        rssDelta200To1000Mb,
        wasmHeapMbByCycle: wasmBytesSamples,
      },
    },
    null,
    2,
  ),
);

const overallGo = fuelPass && oomPass && latencyPass && reentryPass;
console.log("\n=== VERDICT ===");
console.log(
  JSON.stringify({
    verdict: overallGo ? "GO" : "NO-GO",
    fuelPass,
    oomPass,
    latencyPass,
    reentryPass,
  }),
);
