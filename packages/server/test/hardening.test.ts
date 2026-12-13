import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createServer, PluginRegistry, startHttpServer } from "../src/index.ts";
import { reqJson, serverToyPlugin, setupJoinedMatch, withTempDb } from "./fixtures.ts";

describe("Phase 4 server hardening: LRU cache, SSE keep-alive/shutdown, and Bun.serve CLI", () => {
  test("bounded LRU cache evicts oldest match even with an open resolution and rehydrates cleanly on the next answer", async () => {
    await withTempDb(async (dbPath) => {
      const registry = new PluginRegistry({ plugins: [serverToyPlugin()] });
      const srv = createServer({ dbPath, registry, maxCachedMatches: 2, sseKeepAliveMs: 0 });
      try {
        const m1 = await setupJoinedMatch(srv.app, { seats: ["alice", "bob"], plugins: ["toy"] });
        expect(srv.service.cachedMatchCount).toBe(1);

        // Open a 2-step resolution on m1 (choice 0 for alice -> choice 1 for bob).
        const openRes = await reqJson<{
          version: number;
          resolution: { resolutionId: string; choiceIndex: number };
        }>(srv.app, "POST", `/matches/${m1.matchId}/commands`, {
          token: m1.tokens.alice,
          body: { commandId: "c1", expectedVersion: 0, action: { type: "chain" } },
        });
        expect(openRes.status).toBe(200);
        expect(openRes.body.resolution.choiceIndex).toBe(0);
        const resId = openRes.body.resolution.resolutionId;

        // Creating m2 and m3 pushes m1 out of the 2-slot LRU cache!
        const m2 = await setupJoinedMatch(srv.app, { seats: ["alice", "bob"], plugins: ["toy"] });
        expect(srv.service.cachedMatchCount).toBe(2);
        const m3 = await setupJoinedMatch(srv.app, { seats: ["alice", "bob"], plugins: ["toy"] });
        expect(srv.service.cachedMatchCount).toBe(2);

        // Touch m2 so m3 becomes oldest, then answer m1 (currently evicted!) -> rehydrates via reopen().
        const m2State = await reqJson<{ version: number }>(srv.app, "GET", `/matches/${m2.matchId}`, {
          token: m2.tokens.alice,
        });
        expect(m2State.status).toBe(200);
        expect(srv.service.cachedMatchCount).toBe(2);

        const ans0 = await reqJson<{
          version: number;
          resolution: { resolutionId: string; choiceIndex: number };
        }>(srv.app, "POST", `/matches/${m1.matchId}/commands`, {
          token: m1.tokens.alice,
          body: { commandId: "c2", resolutionId: resId, choiceIndex: 0, selected: ["opt_a"] },
        });
        expect(ans0.status).toBe(200);
        expect(ans0.body.resolution).toEqual({ resolutionId: resId, choiceIndex: 1 });
        expect(srv.service.cachedMatchCount).toBe(2);

        // Evict m1 again by touching m3 and m2, then submit final answer for m1 -> commits cleanly!
        await reqJson(srv.app, "GET", `/matches/${m3.matchId}`, { token: m3.tokens.alice });
        await reqJson(srv.app, "GET", `/matches/${m2.matchId}`, { token: m2.tokens.alice });
        expect(srv.service.cachedMatchCount).toBe(2);

        const ans1 = await reqJson<{ version: number; resolution: null }>(
          srv.app,
          "POST",
          `/matches/${m1.matchId}/commands`,
          {
            token: m1.tokens.bob,
            body: { commandId: "c3", resolutionId: resId, choiceIndex: 1, selected: ["resp_x"] },
          },
        );
        expect(ans1.status).toBe(200);
        expect(ans1.body.version).toBe(1);
        expect(ans1.body.resolution).toBeNull();
        expect(srv.service.cachedMatchCount).toBe(2);
      } finally {
        srv.close();
      }
    });
  });

  test("maxCachedMatches: 0 disables caching and invalid values throw RangeError", async () => {
    const registry = new PluginRegistry({ plugins: [serverToyPlugin()] });
    expect(() => createServer({ registry, maxCachedMatches: -1 })).toThrow(RangeError);
    expect(() => createServer({ registry, maxCachedMatches: 1.5 })).toThrow(RangeError);
    expect(() => createServer({ registry, maxBodyBytes: 0 })).toThrow(RangeError);
    expect(() => createServer({ registry, maxBodyBytes: -10 })).toThrow(RangeError);
    expect(() => createServer({ registry, maxBodyBytes: 1.5 })).toThrow(RangeError);
    expect(() => createServer({ registry, maxBodyBytes: Number.NaN })).toThrow(RangeError);
    expect(() => createServer({ registry, maxBodyBytes: Number.POSITIVE_INFINITY })).toThrow(RangeError);

    const srv = createServer({ registry, maxCachedMatches: 0, sseKeepAliveMs: 0 });
    try {
      const m = await setupJoinedMatch(srv.app, { seats: ["alice", "bob"], plugins: ["toy"] });
      expect(srv.service.cachedMatchCount).toBe(0);
      const step = await reqJson<{ version: number }>(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: { commandId: "c1", expectedVersion: 0, action: { type: "public_step" } },
      });
      expect(step.status).toBe(200);
      expect(step.body.version).toBe(1);
      expect(srv.service.cachedMatchCount).toBe(0);
    } finally {
      srv.close();
    }
  });

  test("SSE keep-alive emits comment frames without advancing streamSeq and createServer().close() tears down active streams", async () => {
    const registry = new PluginRegistry({ plugins: [serverToyPlugin()] });
    const srv = createServer({ registry, sseKeepAliveMs: 25 });
    const m = await setupJoinedMatch(srv.app, { seats: ["alice", "bob"], plugins: ["toy"] });

    const res = await srv.app.fetch(
      new Request(`http://localhost/matches/${m.matchId}/stream`, {
        method: "GET",
        headers: { Authorization: `Bearer ${m.tokens.alice}`, Accept: "text/event-stream" },
      }),
    );
    expect(res.status).toBe(200);
    expect(srv.activeStreamCount()).toBe(1);

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seenSnapshot = false;
    let seenKeepAlive = false;
    let buf = "";

    const deadline = Date.now() + 1500;
    while ((!seenSnapshot || !seenKeepAlive) && Date.now() < deadline) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buf += decoder.decode(chunk.value, { stream: true });
      if (buf.includes("event: snapshot\n")) seenSnapshot = true;
      if (buf.includes(": keep-alive\n\n")) seenKeepAlive = true;
    }
    expect(seenSnapshot).toBe(true);
    expect(seenKeepAlive).toBe(true);

    // Server close() must clean up active SSE streams and close the stream cleanly.
    srv.close();
    expect(srv.activeStreamCount()).toBe(0);

    // Draining the reader must reach EOF cleanly without hanging on keep-alive timers.
    let closed = false;
    for (let i = 0; i < 10; i++) {
      const next = await Promise.race([
        reader.read(),
        new Promise<null>((r) => setTimeout(() => r(null), 500)),
      ]);
      if (next === null) break;
      if (next.done) {
        closed = true;
        break;
      }
    }
    expect(closed).toBe(true);
  });

  test("startHttpServer() rehydrates open matches before listening, serves live HTTP+SSE with safe idleTimeout, and stops cleanly", async () => {
    await withTempDb(async (dbPath) => {
      const registry = new PluginRegistry({ plugins: [serverToyPlugin()] });

      // Phase A: create a match and leave an open resolution persisted in SQLite.
      const seedSrv = createServer({ dbPath, registry, sseKeepAliveMs: 0 });
      let matchId = "";
      let aliceToken = "";
      let resId = "";
      try {
        const m = await setupJoinedMatch(seedSrv.app, { seats: ["alice", "bob"], plugins: ["toy"] });
        matchId = m.matchId;
        aliceToken = m.tokens.alice!;
        const opened = await reqJson<{ resolution: { resolutionId: string } }>(
          seedSrv.app,
          "POST",
          `/matches/${matchId}/commands`,
          {
            token: aliceToken,
            body: { commandId: "open-1", expectedVersion: 0, action: { type: "chain" } },
          },
        );
        expect(opened.status).toBe(200);
        resId = opened.body.resolution.resolutionId;
      } finally {
        seedSrv.close();
      }

      // Reject misconfigured idleTimeout <= sseKeepAliveMs.
      await expect(
        startHttpServer({ port: 0, dbPath, registry, sseKeepAliveMs: 15_000, idleTimeout: 10 }),
      ).rejects.toThrow(RangeError);

      // Phase B: boot standalone Bun.serve entrypoint against the same SQLite DB.
      const running = await startHttpServer({ port: 0, dbPath, registry, sseKeepAliveMs: 30 });
      try {
        expect(running.rehydrated).toEqual([{ matchId, status: "rehydrated" }]);
        expect(running.port).toBeGreaterThan(0);

        const health = await fetch(`${running.url}/health`);
        expect(health.status).toBe(200);
        expect(await health.json()).toEqual({ status: "ok" });

        // Rehydrated open resolution is immediately visible via HTTP.
        const stateRes = await fetch(`${running.url}/matches/${matchId}`, {
          headers: { Authorization: `Bearer ${aliceToken}` },
        });
        expect(stateRes.status).toBe(200);
        const stateJson = (await stateRes.json()) as { resolution: { resolutionId: string; choiceIndex: number } };
        expect(stateJson.resolution).toEqual({ resolutionId: resId, choiceIndex: 0 });

        // Live SSE over real TCP receives snapshot + keep-alive comment.
        const abort = new AbortController();
        const sseRes = await fetch(`${running.url}/matches/${matchId}/stream`, {
          headers: { Authorization: `Bearer ${aliceToken}`, Accept: "text/event-stream" },
          signal: abort.signal,
        });
        expect(sseRes.status).toBe(200);
        const reader = sseRes.body!.getReader();
        const decoder = new TextDecoder();
        let text = "";
        const deadline = Date.now() + 1500;
        while ((!text.includes("event: snapshot\n") || !text.includes(": keep-alive\n\n")) && Date.now() < deadline) {
          const r = await reader.read();
          if (r.done) break;
          text += decoder.decode(r.value, { stream: true });
        }
        expect(text).toContain("event: snapshot\n");
        expect(text).toContain(": keep-alive\n\n");
        abort.abort();
        await reader.cancel().catch(() => {});
      } finally {
        await running.stop();
      }
      expect(running.server.activeStreamCount()).toBe(0);
    });
  });

  test("persistCommit prunes superseded snapshots (keeping only latest version) and getReplay verifies outside MatchLock", async () => {
    await withTempDb(async (dbPath) => {
      const registry = new PluginRegistry({ plugins: [serverToyPlugin()] });
      const srv = createServer({ dbPath, registry, sseKeepAliveMs: 0 });
      try {
        const m = await setupJoinedMatch(srv.app, { seats: ["alice", "bob"], plugins: ["toy"] });

        // Commit 3 sequential commands (alternating alice/bob, ending with win).
        const r1 = await reqJson<{ version: number }>(srv.app, "POST", `/matches/${m.matchId}/commands`, {
          token: m.tokens.alice,
          body: { commandId: "p1", expectedVersion: 0, action: { type: "public_step" } },
        });
        expect(r1.status).toBe(200);
        const r2 = await reqJson<{ version: number }>(srv.app, "POST", `/matches/${m.matchId}/commands`, {
          token: m.tokens.bob,
          body: { commandId: "p2", expectedVersion: 1, action: { type: "public_step" } },
        });
        expect(r2.status).toBe(200);
        const r3 = await reqJson<{ version: number }>(srv.app, "POST", `/matches/${m.matchId}/commands`, {
          token: m.tokens.alice,
          body: { commandId: "p3", expectedVersion: 2, action: { type: "win" } },
        });
        expect(r3.status).toBe(200);
        expect(r3.body.version).toBe(3);

        // Verify SQLite holds exactly 1 snapshot row for this match at version 3.
        const ro = new Database(dbPath, { readonly: true });
        try {
          const row = ro
            .query("SELECT COUNT(*) AS cnt, MAX(version) AS max_v FROM snapshots WHERE match_id = ?")
            .get(m.matchId) as { cnt: number; max_v: number };
          expect(row).toEqual({ cnt: 1, max_v: 3 });
        } finally {
          ro.close();
        }

        // Replay verification (outside MatchLock) succeeds and preserves exact command history.
        const replayRes = await reqJson<{ version: number; commands: unknown[] }>(
          srv.app,
          "GET",
          `/matches/${m.matchId}/replay`,
          { token: m.tokens.alice },
        );
        expect(replayRes.status).toBe(200);
        expect(replayRes.body.version).toBe(3);
        expect(replayRes.body.commands.length).toBe(3);
      } finally {
        srv.close();
      }
    });
  });
});
