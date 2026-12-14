import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { KernelError, RuleViolation, toErrorInfo } from "@innovation/engine";
import { ServerError } from "./errors.js";
import { OPENAPI_SPEC } from "./openapi.js";
import type { StreamFrame } from "./ports.js";
import { MatchService, type MatchServiceOptions } from "./service.js";
import { SqliteMatchStore } from "./store.js";

export const DEFAULT_MAX_BODY_BYTES = 128 * 1024;
export const DEFAULT_SSE_KEEP_ALIVE_MS = 15_000;

export interface CreateAppOptions {
  /** Maximum accepted HTTP request body size in bytes for JSON endpoints. Defaults to 128 KiB. */
  maxBodyBytes?: number;
  /** Interval in milliseconds for SSE `: keep-alive` comment frames. Defaults to 15_000; 0 disables. */
  sseKeepAliveMs?: number;
  /** Optional registry tracking cleanup callbacks for active SSE streams so server shutdown closes them cleanly. */
  activeStreams?: Set<() => void>;
}

const encoder = new TextEncoder();
const SSE_KEEP_ALIVE_CHUNK = encoder.encode(": keep-alive\n\n");

export function formatSseFrame(frame: StreamFrame): Uint8Array {
  const text = `id: ${frame.streamSeq}\nevent: ${frame.type}\ndata: ${JSON.stringify(frame.data)}\n\n`;
  return encoder.encode(text);
}

async function parseJsonBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new ServerError("INVALID_REQUEST", 400, { reason: "invalid_json" });
  }
}

export function createApp(service: MatchService, options: CreateAppOptions = {}): Hono {
  const app = new Hono();
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new RangeError("maxBodyBytes must be a positive safe integer");
  }
  const sseKeepAliveMs = options.sseKeepAliveMs ?? DEFAULT_SSE_KEEP_ALIVE_MS;
  if (!Number.isFinite(sseKeepAliveMs) || sseKeepAliveMs < 0) {
    throw new RangeError("sseKeepAliveMs must be a non-negative number");
  }
  const activeStreams = options.activeStreams ?? new Set<() => void>();

  app.use(
    "*",
    bodyLimit({
      maxSize: maxBodyBytes,
      onError: (c) =>
        c.json(
          { error: { code: "PAYLOAD_TOO_LARGE", params: { maxBytes: maxBodyBytes } } },
          413,
        ),
    }),
  );

  app.onError((err, c) => {
    if (err instanceof ServerError) {
      return c.json(err.toBody(), err.status);
    }
    // Client-originated KernelError/RuleViolation paths (POST /matches, /validate, /commands)
    // catch and map explicitly before here; anything reaching app.onError is a plugin/server fault.
    if (err instanceof KernelError || err instanceof RuleViolation) {
      return c.json({ error: toErrorInfo(err) }, 500);
    }
    return c.json({ error: { code: "INTERNAL_ERROR", params: {} } }, 500);
  });

  app.get("/health", (c) => c.json({ status: "ok" }, 200));

  app.get("/openapi.json", (c) => c.json(OPENAPI_SPEC, 200));

  app.post("/matches", async (c) => {
    const body = await parseJsonBody(c);
    const created = await service.createMatch(body);
    return c.json(created, 201);
  });

  app.post("/matches/:id/join", async (c) => {
    const matchId = c.req.param("id");
    const body = await parseJsonBody(c);
    const joined = await service.joinMatch(matchId, body);
    return c.json(joined, 200);
  });

  app.get("/matches/:id", async (c) => {
    const matchId = c.req.param("id");
    const seat = service.authenticate(matchId, c.req.header("authorization"));
    const snapshot = await service.getMatchState(matchId, seat);
    return c.json(snapshot, 200);
  });

  app.get("/matches/:id/public", async (c) => {
    const matchId = c.req.param("id");
    service.authenticate(matchId, c.req.header("authorization"));
    return c.json(await service.getPublicState(matchId), 200);
  });

  app.post("/matches/:id/validate", async (c) => {
    const matchId = c.req.param("id");
    const seat = service.authenticate(matchId, c.req.header("authorization"));
    const body = await parseJsonBody(c);
    const result = await service.validateMatchAction(matchId, seat, body);
    return c.json(result, 200);
  });

  app.post("/matches/:id/commands", async (c) => {
    const matchId = c.req.param("id");
    const seat = service.authenticate(matchId, c.req.header("authorization"));
    const body = await parseJsonBody(c);
    const res = await service.executeCommand(matchId, seat, body);
    return c.json(res.body, res.statusCode as ContentfulStatusCode);
  });

  app.get("/matches/:id/stream", async (c) => {
    const matchId = c.req.param("id");
    const seat = service.authenticate(matchId, c.req.header("authorization"));
    const lastEventId = c.req.header("last-event-id");

    // Open stream BEFORE constructing Response so RULESET_MISMATCH / MATCH_NOT_FOUND
    // return proper JSON error status codes rather than a broken 200 SSE stream.
    let closed = false;
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
    let keepAliveTimer: ReturnType<typeof setInterval> | null = null;
    const preStartBuffer: StreamFrame[] = [];

    const { initialFrames, unsubscribe } = await service.openStream(matchId, seat, lastEventId, (frame) => {
      if (closed) return;
      if (!controllerRef) {
        preStartBuffer.push(frame);
        return;
      }
      try {
        controllerRef.enqueue(formatSseFrame(frame));
      } catch {
        cleanup();
      }
    });

    const signal = c.req.raw.signal;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      activeStreams.delete(cleanup);
      signal.removeEventListener("abort", cleanup);
      if (keepAliveTimer !== null) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
      }
      unsubscribe();
      if (controllerRef) {
        try {
          controllerRef.close();
        } catch {
          // already closed
        }
        controllerRef = null;
      }
    };

    activeStreams.add(cleanup);
    if (signal.aborted) {
      cleanup();
    } else {
      signal.addEventListener("abort", cleanup, { once: true });
    }

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (closed) {
          try {
            controller.close();
          } catch {
            // already closed
          }
          return;
        }
        controllerRef = controller;
        try {
          for (const frame of initialFrames) {
            controller.enqueue(formatSseFrame(frame));
          }
          for (const frame of preStartBuffer) {
            controller.enqueue(formatSseFrame(frame));
          }
          preStartBuffer.length = 0;
          if (sseKeepAliveMs > 0 && !closed) {
            keepAliveTimer = setInterval(() => {
              if (closed || !controllerRef) {
                cleanup();
                return;
              }
              try {
                controllerRef.enqueue(SSE_KEEP_ALIVE_CHUNK);
              } catch {
                cleanup();
              }
            }, sseKeepAliveMs);
            if (typeof keepAliveTimer === "object" && keepAliveTimer !== null && "unref" in keepAliveTimer) {
              (keepAliveTimer as { unref: () => void }).unref();
            }
          }
        } catch {
          cleanup();
        }
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  });

  app.get("/matches/:id/replay", async (c) => {
    const matchId = c.req.param("id");
    const seat = service.authenticate(matchId, c.req.header("authorization"));
    const replay = await service.getReplay(matchId, seat);
    return c.json(replay, 200);
  });

  app.get("/matches/:id/replay/frames", async (c) => {
    const matchId = c.req.param("id");
    const seat = service.authenticate(matchId, c.req.header("authorization"));
    return c.json(await service.getReplayFrames(matchId, seat), 200);
  });

  app.post("/matches/:id/push-subscriptions", async (c) => {
    const matchId = c.req.param("id");
    const seat = service.authenticate(matchId, c.req.header("authorization"));
    const body = await parseJsonBody(c);
    const saved = await service.addPushSubscription(matchId, seat, body);
    return c.json(saved, 200);
  });

  app.delete("/matches/:id/push-subscriptions", async (c) => {
    const matchId = c.req.param("id");
    const seat = service.authenticate(matchId, c.req.header("authorization"));
    const endpoint = c.req.query("endpoint") ?? "";
    const result = await service.removePushSubscription(matchId, seat, endpoint);
    return c.json(result, 200);
  });

  return app;
}

export interface CreateServerOptions extends Omit<MatchServiceOptions, "store">, CreateAppOptions {
  dbPath?: string;
  store?: MatchServiceOptions["store"];
}

export function createServer(options: CreateServerOptions = {}): {
  app: Hono;
  service: MatchService;
  store: MatchServiceOptions["store"];
  activeStreamCount: () => number;
  closeStreams: () => void;
  close: () => void;
} {
  const store = options.store ?? new SqliteMatchStore(options.dbPath ?? ":memory:");
  const service = new MatchService({ ...options, store });
  const activeStreams = options.activeStreams ?? new Set<() => void>();
  const app = createApp(service, {
    maxBodyBytes: options.maxBodyBytes,
    sseKeepAliveMs: options.sseKeepAliveMs,
    activeStreams,
  });
  const closeStreams = () => {
    for (const closeStream of [...activeStreams]) {
      closeStream();
    }
  };
  return {
    app,
    service,
    store,
    activeStreamCount: () => activeStreams.size,
    closeStreams,
    close: () => {
      closeStreams();
      store.close();
    },
  };
}
