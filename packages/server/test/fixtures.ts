import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";
import type {
  Action,
  CardRecord,
  Ctx,
  Json,
  Manifest,
  OpCtx,
  PluginBundle,
  Seat,
} from "@innovation/engine";
import {
  createServer,
  PluginRegistry,
  type CreateServerOptions,
  type NotificationEvent,
  type Notifier,
  type StreamFrame,
} from "../src/index.ts";
import { syntheticGamePlugin } from "./synthetic-game-plugin.ts";

export class RecordingNotifier implements Notifier {
  readonly events: NotificationEvent[] = [];

  notify(event: NotificationEvent): void {
    this.events.push(event);
  }

  clear(): void {
    this.events.length = 0;
  }
}

export function withTempDb<T>(fn: (dbPath: string) => Promise<T> | T): Promise<T> | T {
  const dir = mkdtempSync(join(tmpdir(), "innovation-server-test-"));
  const dbPath = join(dir, "test.sqlite");
  const cleanup = () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  };
  try {
    const res = fn(dbPath);
    if (res instanceof Promise) {
      return res.finally(cleanup);
    }
    cleanup();
    return res;
  } catch (err) {
    cleanup();
    throw err;
  }
}

export async function reqJson<T = Record<string, unknown>>(
  app: Hono,
  method: string,
  path: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: T; rawText: string }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    }),
  );
  const rawText = await res.text();
  const body = (rawText.length > 0 ? JSON.parse(rawText) : null) as T;
  return { status: res.status, body, rawText };
}

export interface ParsedSseEvent {
  id: number;
  event: StreamFrame["type"];
  data: Record<string, unknown>;
}

export class SseTestClient {
  private readonly controller = new AbortController();
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private readonly queue: ParsedSseEvent[] = [];
  private closed = false;

  private constructor(reader: ReadableStreamDefaultReader<Uint8Array>) {
    this.reader = reader;
  }

  static async connect(
    app: Hono,
    path: string,
    token: string,
    lastEventId?: string | number,
  ): Promise<{ status: number; client?: SseTestClient; errorBody?: Record<string, unknown> }> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "text/event-stream",
    };
    if (lastEventId !== undefined) {
      headers["Last-Event-ID"] = String(lastEventId);
    }
    const controller = new AbortController();
    const res = await app.fetch(
      new Request(`http://localhost${path}`, {
        method: "GET",
        headers,
        signal: controller.signal,
      }),
    );
    if (res.status !== 200) {
      const errorBody = (await res.json()) as Record<string, unknown>;
      return { status: res.status, errorBody };
    }
    const client = new SseTestClient(res.body!.getReader());
    // Replace internal controller with the request's abort controller
    (client as unknown as { controller: AbortController }).controller = controller;
    return { status: 200, client };
  }

  private parseBuffer(): void {
    while (true) {
      const sep = this.buffer.indexOf("\n\n");
      if (sep === -1) break;
      const chunk = this.buffer.slice(0, sep);
      this.buffer = this.buffer.slice(sep + 2);
      if (!chunk.trim()) continue;
      let id = -1;
      let event = "";
      let dataLines: string[] = [];
      for (const line of chunk.split("\n")) {
        if (line.startsWith("id:")) id = Number(line.slice(3).trim());
        else if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      }
      this.queue.push({
        id,
        event: event as StreamFrame["type"],
        data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
      });
    }
  }

  async nextEvent(timeoutMs = 2000): Promise<ParsedSseEvent> {
    this.parseBuffer();
    if (this.queue.length > 0) return this.queue.shift()!;

    const deadline = Date.now() + timeoutMs;
    while (this.queue.length === 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Timed out waiting for SSE event");
      const readResult = await Promise.race([
        this.reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Timed out waiting for SSE event")), remaining),
        ),
      ]);
      if (readResult.done) {
        this.closed = true;
        throw new Error("SSE stream closed before next event");
      }
      this.buffer += this.decoder.decode(readResult.value, { stream: true });
      this.parseBuffer();
    }
    return this.queue.shift()!;
  }

  async collect(count: number, timeoutMs = 2000): Promise<ParsedSseEvent[]> {
    const out: ParsedSseEvent[] = [];
    for (let i = 0; i < count; i++) {
      out.push(await this.nextEvent(timeoutMs));
    }
    return out;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.controller.abort();
    try {
      await this.reader.cancel();
    } catch {
      // ignore cancel error
    }
  }
}

export interface ServerToyPluginOptions {
  codeHash?: string;
  /** If true, the second choice in `chain_fault` throws a runtime plugin error. */
  faultOnSecondChoice?: boolean;
  /** If provided, `nondet_choice` varies its preview choice params by call counter to trigger reopen drift. */
  nondetCounter?: { count: number };
}

/**
 * Minimal deterministic plugin designed to exercise every server contract cleanly:
 * - Owner-only `hand` zone + public `table` zone + owner-only `secret` store + public `turn` store
 * - `secret_step`: moves a card into caller's private hand + writes caller's private store (hidden from opponents!)
 * - `public_step`: advances turn to next seat + moves a card to public table
 * - `chain`: 2-step resolution (choice 0 for actor, choice 1 for opponent, then commits)
 * - `fault_now`: immediately throws a plugin error (depth-0 void)
 * - `chain_fault`: opens choice 0 (with a provisional public event), then throws on answer (mid-chain void)
 * - `nondet_chain`: opens choice 0 whose params mutate on subsequent calls if `nondetCounter` is enabled
 * - `win`: finishes the match immediately with actor as winner
 */
export function serverToyPlugin(options: ServerToyPluginOptions = {}): PluginBundle {
  const manifest: Manifest = {
    id: "toy",
    version: "0.1.0",
    engineApi: "^0.1",
    zones: [
      { id: "deck", owner: "shared", keyed: false, cards: "none", count: "all" },
      { id: "hand", owner: "seat", keyed: false, cards: "owner", count: "owner" },
      { id: "table", owner: "shared", keyed: false, cards: "all", count: "all" },
    ],
    store: [
      { id: "turn", scope: "shared", visibility: "all", initial: 0 },
      { id: "secretNote", scope: "seat", visibility: "owner", initial: 0 },
    ],
    ops: [
      { id: "deal", handler: "opDeal" },
      { id: "secretDraw", handler: "opSecretDraw" },
      { id: "publicMove", handler: "opPublicMove" },
      { id: "advanceTurn", handler: "opAdvanceTurn" },
      { id: "endMatch", handler: "opEndMatch" },
    ],
    actions: [
      { id: "secret_step", handler: "actSecretStep", validate: "valTurn" },
      { id: "public_step", handler: "actPublicStep", validate: "valTurn" },
      { id: "chain", handler: "actChain", validate: "valTurn" },
      { id: "chain_resume", handler: "actChainResume", validate: "valTurn" },
      { id: "fault_now", handler: "actFaultNow", validate: "valTurn" },
      { id: "chain_fault", handler: "actChainFault", validate: "valTurn" },
      { id: "nondet_chain", handler: "actNondetChain", validate: "valTurn" },
      { id: "win", handler: "actWin", validate: "valTurn" },
    ],
    setup: "setup",
    legal: "legal",
  };

  const cards: CardRecord[] = Array.from({ length: 20 }, (_, i) => ({
    id: `T${String(i + 1).padStart(2, "0")}`,
    age: 1,
  }));

  function activeSeat(ctx: Ctx): Seat {
    const seats = ctx.seats();
    const idx = Number(ctx.store("turn")) % seats.length;
    return seats[idx]!;
  }

  function otherSeat(ctx: Ctx, seat: Seat): Seat {
    const seats = ctx.seats();
    const idx = seats.indexOf(seat);
    return seats[(idx + 1) % seats.length]!;
  }

  const handlers = {
    setup(ctx: Ctx) {
      ctx.op("deal", {});
    },
    opDeal(ctx: OpCtx) {
      for (const c of cards) {
        ctx.spawn(c.id, { zone: "deck" });
      }
      ctx.shuffle({ zone: "deck" });
      for (const s of ctx.seats()) {
        const top = ctx.pile({ zone: "deck" }).cards.at(-1);
        if (top) ctx.move(top, { zone: "deck" }, { zone: "hand", seat: s });
      }
    },
    opSecretDraw(ctx: OpCtx, input: { seat: Seat }) {
      const top = ctx.pile({ zone: "deck" }).cards.at(-1);
      if (top) {
        ctx.move(top, { zone: "deck" }, { zone: "hand", seat: input.seat });
      }
      const prev = Number(ctx.store("secretNote", input.seat) ?? 0);
      ctx.setStore("secretNote", prev + 1, input.seat);
    },
    opPublicMove(ctx: OpCtx) {
      const top = ctx.pile({ zone: "deck" }).cards.at(-1);
      if (top) {
        ctx.move(top, { zone: "deck" }, { zone: "table" });
      }
    },
    opAdvanceTurn(ctx: OpCtx) {
      const prev = Number(ctx.store("turn"));
      ctx.setStore("turn", prev + 1);
    },
    opEndMatch(ctx: OpCtx, input: { winner: Seat; reason: string }) {
      ctx.finish([input.winner], input.reason);
    },
    legal(ctx: Ctx, input: { seat: Seat }) {
      if (activeSeat(ctx) !== input.seat) return [];
      return [
        { type: "secret_step" },
        { type: "public_step" },
        { type: "chain" },
        { type: "chain_resume" },
        { type: "fault_now" },
        { type: "chain_fault" },
        { type: "nondet_chain" },
        { type: "win" },
      ];
    },
    valTurn(ctx: Ctx, action: Action) {
      if (activeSeat(ctx) !== action.seat) {
        ctx.reject("NOT_YOUR_TURN", { active: activeSeat(ctx) });
      }
    },
    actSecretStep(ctx: Ctx, action: Action) {
      if (activeSeat(ctx) !== action.seat) ctx.reject("NOT_YOUR_TURN");
      ctx.op("secretDraw", { seat: action.seat });
    },
    actPublicStep(ctx: Ctx, action: Action) {
      if (activeSeat(ctx) !== action.seat) ctx.reject("NOT_YOUR_TURN");
      ctx.op("publicMove", {});
      ctx.op("advanceTurn", {});
    },
    actChain(ctx: Ctx, action: Action) {
      if (activeSeat(ctx) !== action.seat) ctx.reject("NOT_YOUR_TURN");
      ctx.op("publicMove", {});
      const [first] = ctx.choose({
        seat: action.seat,
        prompt: "step_one",
        options: [{ id: "opt_a" }, { id: "opt_b" }],
        min: 1,
        max: 1,
      });
      const opp = otherSeat(ctx, action.seat);
      const [second] = ctx.choose({
        seat: opp,
        prompt: "step_two",
        params: { picked: first! },
        options: [{ id: "resp_x" }, { id: "resp_y" }],
        min: 1,
        max: 1,
      });
      if (second === "resp_x") {
        ctx.op("publicMove", {});
      }
      ctx.op("advanceTurn", {});
    },
    actChainResume(ctx: Ctx, action: Action) {
      if (activeSeat(ctx) !== action.seat) ctx.reject("NOT_YOUR_TURN");
      const opp = otherSeat(ctx, action.seat);
      ctx.choose({
        seat: opp,
        prompt: "resume_choice",
        options: [{ id: "done" }],
        min: 1,
        max: 1,
      });
      // Turn intentionally stays on action.seat (e.g. action 1 of a 2-action turn).
      ctx.op("publicMove", {});
    },
    actFaultNow(ctx: Ctx, action: Action) {
      if (activeSeat(ctx) !== action.seat) ctx.reject("NOT_YOUR_TURN");
      throw new Error("boom_depth_0");
    },
    actChainFault(ctx: Ctx, action: Action) {
      if (activeSeat(ctx) !== action.seat) ctx.reject("NOT_YOUR_TURN");
      ctx.op("publicMove", {});
      ctx.choose({
        seat: action.seat,
        prompt: "before_fault",
        options: [{ id: "trigger_fault" }, { id: "safe" }],
        min: 1,
        max: 1,
      });
      if (options.faultOnSecondChoice !== false) {
        throw new Error("boom_mid_chain");
      }
      ctx.op("advanceTurn", {});
    },
    actNondetChain(ctx: Ctx, action: Action) {
      if (activeSeat(ctx) !== action.seat) ctx.reject("NOT_YOUR_TURN");
      const counter = options.nondetCounter ? ++options.nondetCounter.count : 1;
      ctx.op("publicMove", {});
      ctx.choose({
        seat: action.seat,
        prompt: "nondet_prompt",
        params: { run: counter },
        options: [{ id: "ok" }],
        min: 1,
        max: 1,
      });
      ctx.op("advanceTurn", {});
    },
    actWin(ctx: Ctx, action: Action) {
      if (activeSeat(ctx) !== action.seat) ctx.reject("NOT_YOUR_TURN");
      ctx.op("endMatch", { winner: action.seat, reason: "toy_win" });
    },
  };

  return {
    manifest,
    handlers: handlers as unknown as Record<string, (ctx: never, input: never) => unknown>,
    cards,
    codeHash: options.codeHash ?? "toy-v1",
  };
}

export function createSynthRegistry(options: { toyOptions?: ServerToyPluginOptions } = {}): PluginRegistry {
  return new PluginRegistry({
    plugins: [syntheticGamePlugin(), serverToyPlugin(options.toyOptions)],
    defaultPlugins: ["synth"],
  });
}

export function createToyServer(options: {
  dbPath?: string;
  toyOptions?: ServerToyPluginOptions;
  notifier?: Notifier;
  store?: CreateServerOptions["store"];
  eventBus?: CreateServerOptions["eventBus"];
  maxBodyBytes?: number;
  sseKeepAliveMs?: number;
} = {}) {
  const registry = createSynthRegistry({ toyOptions: options.toyOptions });
  return createServer({
    dbPath: options.dbPath,
    registry,
    notifier: options.notifier,
    store: options.store,
    eventBus: options.eventBus,
    maxBodyBytes: options.maxBodyBytes,
    sseKeepAliveMs: options.sseKeepAliveMs,
  });
}

export async function setupJoinedMatch(
  app: Hono,
  options: { seats?: Seat[]; plugins?: string[]; config?: Record<string, Json> } = {},
) {
  const seats = options.seats ?? ["alice", "bob"];
  const created = await reqJson<{
    matchId: string;
    rulesetHash: string;
    version: number;
    seats: Seat[];
    joinCodes: Record<Seat, string>;
  }>(app, "POST", "/matches", {
    body: {
      seats,
      ...(options.plugins ? { plugins: options.plugins } : {}),
      ...(options.config ? { config: options.config } : {}),
    },
  });
  if (created.status !== 201) {
    throw new Error(`Failed to create match: ${created.status} ${created.rawText}`);
  }
  const tokens: Record<Seat, string> = {};
  for (const seat of seats) {
    const joined = await reqJson<{ matchId: string; seat: Seat; token: string }>(
      app,
      "POST",
      `/matches/${created.body.matchId}/join`,
      { body: { joinCode: created.body.joinCodes[seat] } },
    );
    if (joined.status !== 200) {
      throw new Error(`Failed to join seat ${seat}: ${joined.status} ${joined.rawText}`);
    }
    tokens[seat] = joined.body.token;
  }
  return { ...created.body, tokens };
}
