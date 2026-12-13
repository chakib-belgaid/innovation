import { createServer, DEFAULT_SSE_KEEP_ALIVE_MS, type CreateServerOptions } from "./app.js";
import { loadRegistryFromEnv } from "./loader.js";

export interface StartHttpServerOptions extends CreateServerOptions {
  /** TCP port to bind. Use `0` for an ephemeral OS-assigned port. Defaults to 3000. */
  port?: number;
  /** Bind hostname. Defaults to "127.0.0.1". */
  hostname?: string;
  /**
   * Bun HTTP idle timeout in seconds. Defaults to `0` (disabled) so long-lived
   * SSE streams are never dropped by Bun's 10s default before keep-alive fires.
   */
  idleTimeout?: number;
}

export interface RunningHttpServer {
  url: string;
  port: number;
  hostname: string;
  rehydrated: Array<{ matchId: string; status: "rehydrated" | "voided_on_drift" }>;
  server: ReturnType<typeof createServer>;
  stop: () => Promise<void>;
}

export async function startHttpServer(options: StartHttpServerOptions = {}): Promise<RunningHttpServer> {
  const port = options.port ?? 3000;
  const hostname = options.hostname ?? "127.0.0.1";
  const sseKeepAliveMs = options.sseKeepAliveMs ?? DEFAULT_SSE_KEEP_ALIVE_MS;
  const idleTimeout = options.idleTimeout ?? 0;

  if (!Number.isInteger(idleTimeout) || idleTimeout < 0 || idleTimeout > 255) {
    throw new RangeError("idleTimeout must be an integer between 0 and 255 seconds");
  }
  if (idleTimeout > 0 && sseKeepAliveMs > 0 && idleTimeout * 1000 <= sseKeepAliveMs) {
    throw new RangeError(
      `idleTimeout (${idleTimeout}s) must be 0 or strictly greater than sseKeepAliveMs (${sseKeepAliveMs}ms)`,
    );
  }

  const server = createServer({ ...options, sseKeepAliveMs });
  let rehydrated: Array<{ matchId: string; status: "rehydrated" | "voided_on_drift" }>;
  try {
    rehydrated = await server.service.rehydrateOpenMatches();
  } catch (err) {
    server.close();
    throw err;
  }

  let httpServer: ReturnType<typeof Bun.serve>;
  try {
    httpServer = Bun.serve({
      port,
      hostname,
      idleTimeout,
      fetch: server.app.fetch,
    });
  } catch (err) {
    server.close();
    throw err;
  }

  let stopPromise: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    if (!stopPromise) {
      stopPromise = (async () => {
        // 1. Stop accepting new connections immediately, then close existing SSE streams so drain completes.
        const draining = httpServer.stop(false);
        server.closeStreams();
        // 2. Await in-flight HTTP handlers before closing SQLite.
        await draining;
        // 3. Close SQLite (and any streams opened before listener closed).
        server.close();
      })();
    }
    return stopPromise;
  };

  return {
    url: httpServer.url.toString().replace(/\/$/, ""),
    port: httpServer.port ?? port,
    hostname: httpServer.hostname ?? hostname,
    rehydrated,
    server,
    stop,
  };
}

function parseOptionalInt(envName: string): number | undefined {
  const raw = process.env[envName];
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n)) {
    throw new RangeError(`${envName} must be an integer, received "${raw}"`);
  }
  return n;
}

if (import.meta.main) {
  const port = parseOptionalInt("PORT") ?? 3000;
  const hostname = process.env.HOST ?? "127.0.0.1";
  const dbPath = process.env.DB_PATH ?? "./innovation.sqlite";
  const sseKeepAliveMs = parseOptionalInt("SSE_KEEP_ALIVE_MS");
  const maxCachedMatches = parseOptionalInt("MAX_CACHED_MATCHES");
  const maxBodyBytes = parseOptionalInt("MAX_BODY_BYTES");
  const idleTimeout = parseOptionalInt("IDLE_TIMEOUT");

  const registry = await loadRegistryFromEnv();

  const running = await startHttpServer({
    port,
    hostname,
    dbPath,
    registry,
    ...(sseKeepAliveMs !== undefined ? { sseKeepAliveMs } : {}),
    ...(maxCachedMatches !== undefined ? { maxCachedMatches } : {}),
    ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
    ...(idleTimeout !== undefined ? { idleTimeout } : {}),
  });

  console.log(
    JSON.stringify({
      event: "server_started",
      url: running.url,
      dbPath,
      plugins: registry.listPlugins().map((p) => p.manifest.id),
      presets: registry.listPresets(),
      rehydrated: running.rehydrated.length,
    }),
  );

  const shutdown = (signal: string) => {
    void running.stop().finally(() => {
      console.log(JSON.stringify({ event: "server_stopped", signal }));
      process.exit(0);
    });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}
