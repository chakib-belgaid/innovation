import { describe, expect, test } from "bun:test";
import { InMemoryEventBus, SqliteMatchStore, type StreamFrame } from "../src/index.ts";
import { createToyServer, reqJson, setupJoinedMatch, SseTestClient } from "./fixtures.ts";

describe("Phase 3 — auth, seats, join codes, idempotency, and simultaneous setup phases", () => {
  test("POST /matches refuses client seed, hides rng/seed, and hashes join codes + tokens in SQLite", async () => {
    const store = new SqliteMatchStore(":memory:");
    const srv = createToyServer({ store });
    try {
      const bad = await reqJson(srv.app, "POST", "/matches", {
        body: { seats: ["alice", "bob"], seed: "client-seed" },
      });
      expect(bad.status).toBe(400);
      expect((bad.body.error as { code: string }).code).toBe("INVALID_REQUEST");

      const created = await reqJson<{
        matchId: string;
        rulesetHash: string;
        version: number;
        seats: string[];
        joinCodes: Record<string, string>;
      }>(srv.app, "POST", "/matches", {
        body: { seats: ["alice", "bob"] },
      });
      expect(created.status).toBe(201);
      expect(created.rawText).not.toContain("seed");
      expect(created.rawText).not.toContain("rng");
      expect(Object.keys(created.body.joinCodes).sort()).toEqual(["alice", "bob"]);

      // Verify raw join code is NOT stored in SQLite (only its hash).
      const seatRows = store.db
        .query("SELECT seat, join_code_hash, token_hash FROM seats WHERE match_id = ?")
        .all(created.body.matchId) as Array<{ seat: string; join_code_hash: string; token_hash: string | null }>;
      expect(seatRows.length).toBe(2);
      for (const row of seatRows) {
        expect(row.join_code_hash).not.toBe(created.body.joinCodes[row.seat]);
        expect(row.join_code_hash.length).toBe(64);
        expect(row.token_hash).toBeNull();
      }

      // Join alice and verify join_code_hash is cleared and raw token is not stored.
      const joined = await reqJson<{ matchId: string; seat: string; token: string }>(
        srv.app,
        "POST",
        `/matches/${created.body.matchId}/join`,
        { body: { joinCode: created.body.joinCodes.alice } },
      );
      expect(joined.status).toBe(200);
      expect(joined.body.seat).toBe("alice");

      const aliceRow = store.db
        .query("SELECT join_code_hash, token_hash FROM seats WHERE match_id = ? AND seat = 'alice'")
        .get(created.body.matchId) as { join_code_hash: string | null; token_hash: string };
      expect(aliceRow.join_code_hash).toBeNull();
      expect(aliceRow.token_hash).not.toBe(joined.body.token);
      expect(aliceRow.token_hash.length).toBe(64);

      // GET /matches/:id never leaks seed or rng.
      const state = await reqJson(srv.app, "GET", `/matches/${created.body.matchId}`, {
        token: joined.body.token,
      });
      expect(state.status).toBe(200);
      expect(state.rawText).not.toContain("seed");
      expect(state.rawText).not.toContain("rng");
    } finally {
      srv.close();
    }
  });

  test("join codes are atomic and strictly single-use under concurrent join attempts", async () => {
    const srv = createToyServer();
    try {
      const created = await reqJson<{ matchId: string; joinCodes: Record<string, string> }>(
        srv.app,
        "POST",
        "/matches",
        { body: { seats: ["alice", "bob"] } },
      );
      const code = created.body.joinCodes.alice!;

      const [r1, r2, r3] = await Promise.all([
        reqJson(srv.app, "POST", `/matches/${created.body.matchId}/join`, { body: { joinCode: code } }),
        reqJson(srv.app, "POST", `/matches/${created.body.matchId}/join`, { body: { joinCode: code } }),
        reqJson(srv.app, "POST", `/matches/${created.body.matchId}/join`, { body: { joinCode: code } }),
      ]);
      const statuses = [r1.status, r2.status, r3.status].sort();
      expect(statuses).toEqual([200, 401, 401]);

      // Subsequent reuse also fails with 401.
      const reuse = await reqJson(srv.app, "POST", `/matches/${created.body.matchId}/join`, {
        body: { joinCode: code },
      });
      expect(reuse.status).toBe(401);
      expect((reuse.body.error as { code: string }).code).toBe("INVALID_JOIN_CODE");
    } finally {
      srv.close();
    }
  });

  test("strict (match_id, token_hash) auth blocks missing/unknown tokens (401) and cross-match / seat-spoof tokens (403)", async () => {
    const srv = createToyServer();
    try {
      const m1 = await setupJoinedMatch(srv.app, { plugins: ["toy"] });
      const m2 = await setupJoinedMatch(srv.app, { plugins: ["toy"] });

      // Missing and bogus tokens -> 401
      expect((await reqJson(srv.app, "GET", `/matches/${m1.matchId}`)).status).toBe(401);
      expect((await reqJson(srv.app, "GET", `/matches/${m1.matchId}`, { token: "bogus" })).status).toBe(401);

      // Token from m1 used on EVERY authenticated route of m2 -> 403
      const m1Token = m1.tokens.alice!;
      expect((await reqJson(srv.app, "GET", `/matches/${m2.matchId}`, { token: m1Token })).status).toBe(403);
      expect(
        (
          await reqJson(srv.app, "POST", `/matches/${m2.matchId}/validate`, {
            token: m1Token,
            body: { action: { type: "public_step" } },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await reqJson(srv.app, "POST", `/matches/${m2.matchId}/commands`, {
            token: m1Token,
            body: { commandId: "c1", expectedVersion: 0, action: { type: "public_step" } },
          })
        ).status,
      ).toBe(403);
      expect((await reqJson(srv.app, "GET", `/matches/${m2.matchId}/replay`, { token: m1Token })).status).toBe(403);
      expect(
        (
          await reqJson(srv.app, "POST", `/matches/${m2.matchId}/push-subscriptions`, {
            token: m1Token,
            body: { endpoint: "https://push.example/1", keys: { p256dh: "k" } },
          })
        ).status,
      ).toBe(403);
      const sseBlocked = await SseTestClient.connect(srv.app, `/matches/${m2.matchId}/stream`, m1Token);
      expect(sseBlocked.status).toBe(403);

      // Seat spoofing in action.seat -> 403
      const spoofCmd = await reqJson(srv.app, "POST", `/matches/${m1.matchId}/commands`, {
        token: m1.tokens.alice,
        body: { commandId: "spoof-1", expectedVersion: 0, action: { type: "public_step", seat: "bob" } },
      });
      expect(spoofCmd.status).toBe(403);

      const spoofVal = await reqJson(srv.app, "POST", `/matches/${m1.matchId}/validate`, {
        token: m1.tokens.alice,
        body: { action: { type: "public_step", seat: "bob" } },
      });
      expect(spoofVal.status).toBe(403);

      // Seat B trying to answer Seat A's pending choice -> 403 NOT_PENDING_CHOOSER (stored idempotently!)
      const openRes = await reqJson<{ resolution: { resolutionId: string; choiceIndex: number } }>(
        srv.app,
        "POST",
        `/matches/${m1.matchId}/commands`,
        {
          token: m1.tokens.alice,
          body: { commandId: "open-1", expectedVersion: 0, action: { type: "chain" } },
        },
      );
      expect(openRes.status).toBe(200);
      const { resolutionId, choiceIndex } = openRes.body.resolution;

      const wrongChooser = await reqJson(srv.app, "POST", `/matches/${m1.matchId}/commands`, {
        token: m1.tokens.bob,
        body: { commandId: "bob-intrude", resolutionId, choiceIndex, selected: ["opt_a"] },
      });
      expect(wrongChooser.status).toBe(403);
      expect((wrongChooser.body.error as { code: string }).code).toBe("NOT_PENDING_CHOOSER");

      // Retry of Bob's rejected command replays identically with replayed: true
      const wrongChooserRetry = await reqJson(srv.app, "POST", `/matches/${m1.matchId}/commands`, {
        token: m1.tokens.bob,
        body: { commandId: "bob-intrude", resolutionId, choiceIndex, selected: ["opt_a"] },
      });
      expect(wrongChooserRetry.status).toBe(403);
      expect(wrongChooserRetry.body.replayed).toBe(true);
      expect((wrongChooserRetry.body.error as { code: string }).code).toBe("NOT_PENDING_CHOOSER");
    } finally {
      srv.close();
    }
  });

  test("idempotency keyed on (match_id, seat, command_id): replay, COMMAND_ID_REUSED, per-seat isolation, and stored rejection", async () => {
    const srv = createToyServer();
    try {
      const m = await setupJoinedMatch(srv.app, { plugins: ["toy"] });

      // Read-only validateAction does not mutate state.
      const vOk = await reqJson<{ ok: boolean }>(srv.app, "POST", `/matches/${m.matchId}/validate`, {
        token: m.tokens.alice,
        body: { action: { type: "public_step" } },
      });
      expect(vOk.status).toBe(200);
      expect(vOk.body.ok).toBe(true);

      const vBad = await reqJson<{ ok: boolean; error: { code: string } }>(
        srv.app,
        "POST",
        `/matches/${m.matchId}/validate`,
        {
          token: m.tokens.bob,
          body: { action: { type: "public_step" } },
        },
      );
      expect(vBad.status).toBe(200);
      expect(vBad.body.ok).toBe(false);
      expect(vBad.body.error.code).toBe("NOT_YOUR_TURN");

      // Alice commits commandId "shared-cmd-id" at version 0.
      const first = await reqJson<{ version: number; streamSeq: number }>(
        srv.app,
        "POST",
        `/matches/${m.matchId}/commands`,
        {
          token: m.tokens.alice,
          body: { commandId: "shared-cmd-id", expectedVersion: 0, action: { type: "public_step" } },
        },
      );
      expect(first.status).toBe(200);
      expect(first.body.version).toBe(1);

      // Exact retry (even though match is now at version 1!) returns stored response + replayed: true, single DB row.
      const retry = await reqJson<{ version: number; streamSeq: number; replayed: boolean }>(
        srv.app,
        "POST",
        `/matches/${m.matchId}/commands`,
        {
          token: m.tokens.alice,
          body: { action: { type: "public_step" }, expectedVersion: 0, commandId: "shared-cmd-id" },
        },
      );
      expect(retry.status).toBe(200);
      expect(retry.body.replayed).toBe(true);
      expect(retry.body.version).toBe(1);
      expect(retry.body.streamSeq).toBe(first.body.streamSeq);
      expect(srv.store.getCommands(m.matchId).length).toBe(1);

      // Same commandId with different payload -> 409 COMMAND_ID_REUSED.
      const reused = await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: { commandId: "shared-cmd-id", expectedVersion: 0, action: { type: "secret_step" } },
      });
      expect(reused.status).toBe(409);
      expect((reused.body.error as { code: string }).code).toBe("COMMAND_ID_REUSED");

      // Bob uses the EXACT SAME commandId "shared-cmd-id" at version 1 -> succeeds (per-seat isolation!).
      const bobCmd = await reqJson<{ version: number }>(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.bob,
        body: { commandId: "shared-cmd-id", expectedVersion: 1, action: { type: "public_step" } },
      });
      expect(bobCmd.status).toBe(200);
      expect(bobCmd.body.version).toBe(2);
      expect(srv.store.getCommands(m.matchId).length).toBe(2);

      // Bob acts out of turn at version 2 -> 422 stored rejection, retry returns replayed: true.
      const rej = await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.bob,
        body: { commandId: "bob-out-of-turn", expectedVersion: 2, action: { type: "public_step" } },
      });
      expect(rej.status).toBe(422);
      expect((rej.body.error as { code: string }).code).toBe("NOT_YOUR_TURN");

      const rejRetry = await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.bob,
        body: { commandId: "bob-out-of-turn", expectedVersion: 2, action: { type: "public_step" } },
      });
      expect(rejRetry.status).toBe(422);
      expect(rejRetry.body.replayed).toBe(true);
      expect(srv.store.getCommands(m.matchId).length).toBe(2);
    } finally {
      srv.close();
    }
  });

  test("simultaneous initial_commit setup phase: stale expectedVersion returns 409 STALE_VERSION and client auto-retries", async () => {
    const srv = createToyServer();
    try {
      const m = await setupJoinedMatch(srv.app, { seats: ["alice", "bob"] });

      // Both players fetch initial state at version 0; each sees only their own hand.
      const aliceSnap = await reqJson<{
        version: number;
        view: { piles: Array<{ zone: string; seat?: string; cards?: string[]; count?: number }> };
        legalActions: Array<{ type: string; card?: string }>;
      }>(srv.app, "GET", `/matches/${m.matchId}`, { token: m.tokens.alice });
      const bobSnap = await reqJson<{
        version: number;
        view: { piles: Array<{ zone: string; seat?: string; cards?: string[]; count?: number }> };
        legalActions: Array<{ type: string; card?: string }>;
      }>(srv.app, "GET", `/matches/${m.matchId}`, { token: m.tokens.bob });

      expect(aliceSnap.body.version).toBe(0);
      expect(bobSnap.body.version).toBe(0);

      // Secrecy check: Alice sees her own hand cards, NOT Bob's.
      const aliceBobHand = aliceSnap.body.view.piles.find((p) => p.zone === "hand" && p.seat === "bob");
      expect(aliceBobHand?.cards).toBeUndefined();
      expect(aliceBobHand?.count).toBe(2);

      const aliceCommit = aliceSnap.body.legalActions.find((a) => a.type === "initial_commit")!;
      const bobCommit = bobSnap.body.legalActions.find((a) => a.type === "initial_commit")!;
      expect(aliceCommit).toBeDefined();
      expect(bobCommit).toBeDefined();

      // Alice commits first at version 0 -> succeeds, version becomes 1.
      const a1 = await reqJson<{ version: number }>(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: { commandId: "a-commit", expectedVersion: 0, action: aliceCommit },
      });
      expect(a1.status).toBe(200);
      expect(a1.body.version).toBe(1);

      // Bob submits with stale expectedVersion 0 -> 409 STALE_VERSION with { version: 1, streamSeq }.
      const bStale = await reqJson<{ error: { code: string }; version: number; streamSeq: number }>(
        srv.app,
        "POST",
        `/matches/${m.matchId}/commands`,
        {
          token: m.tokens.bob,
          body: { commandId: "b-commit-attempt-1", expectedVersion: 0, action: bobCommit },
        },
      );
      expect(bStale.status).toBe(409);
      expect(bStale.body.error.code).toBe("STALE_VERSION");
      expect(bStale.body.version).toBe(1);
      expect(typeof bStale.body.streamSeq).toBe("number");

      // Bob auto-retries with fresh commandId and updated version 1 -> succeeds, version becomes 2.
      const bRetry = await reqJson<{ version: number; legalActions: Array<{ type: string }> }>(
        srv.app,
        "POST",
        `/matches/${m.matchId}/commands`,
        {
          token: m.tokens.bob,
          body: { commandId: "b-commit-attempt-2", expectedVersion: bStale.body.version, action: bobCommit },
        },
      );
      expect(bRetry.status).toBe(200);
      expect(bRetry.body.version).toBe(2);

      // Whoever went first (alphabetical) can now draw.
      const aliceAfter = await reqJson<{ legalActions: Array<{ type: string }> }>(
        srv.app,
        "GET",
        `/matches/${m.matchId}`,
        { token: m.tokens.alice },
      );
      const bobAfter = await reqJson<{ legalActions: Array<{ type: string }> }>(
        srv.app,
        "GET",
        `/matches/${m.matchId}`,
        { token: m.tokens.bob },
      );
      const activeSeat = aliceAfter.body.legalActions.length > 0 ? "alice" : "bob";
      const activeToken = m.tokens[activeSeat]!;

      const drawVal = await reqJson<{ ok: boolean }>(srv.app, "POST", `/matches/${m.matchId}/validate`, {
        token: activeToken,
        body: { action: { type: "draw" } },
      });
      expect(drawVal.status).toBe(200);
      expect(drawVal.body.ok).toBe(true);

      const drawRes = await reqJson<{ version: number }>(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: activeToken,
        body: { commandId: "draw-1", expectedVersion: 2, action: { type: "draw" } },
      });
      expect(drawRes.status).toBe(200);
      expect(drawRes.body.version).toBe(3);
    } finally {
      srv.close();
    }
  });

  test("concurrent duplicate commandId serializes under per-match lock and stale resolution cursors return 409 STALE_VERSION", async () => {
    const srv = createToyServer();
    try {
      const m = await setupJoinedMatch(srv.app, { plugins: ["toy"] });

      // Two identical requests racing simultaneously with the same commandId.
      const [r1, r2] = await Promise.all([
        reqJson<{ version: number; replayed?: boolean }>(srv.app, "POST", `/matches/${m.matchId}/commands`, {
          token: m.tokens.alice,
          body: { commandId: "race-1", expectedVersion: 0, action: { type: "public_step" } },
        }),
        reqJson<{ version: number; replayed?: boolean }>(srv.app, "POST", `/matches/${m.matchId}/commands`, {
          token: m.tokens.alice,
          body: { commandId: "race-1", expectedVersion: 0, action: { type: "public_step" } },
        }),
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r1.body.version).toBe(1);
      expect(r2.body.version).toBe(1);
      expect([Boolean(r1.body.replayed), Boolean(r2.body.replayed)].sort()).toEqual([false, true]);
      expect(srv.store.getCommands(m.matchId).length).toBe(1);

      // Open chain on Bob's turn (version 1).
      const opened = await reqJson<{ resolution: { resolutionId: string; choiceIndex: number } }>(
        srv.app,
        "POST",
        `/matches/${m.matchId}/commands`,
        {
          token: m.tokens.bob,
          body: { commandId: "bob-chain", expectedVersion: 1, action: { type: "chain" } },
        },
      );
      expect(opened.status).toBe(200);
      const { resolutionId } = opened.body.resolution;

      // Action while resolution is open -> 409 STALE_VERSION with current resolution cursor.
      const blockedAction = await reqJson<{
        error: { code: string };
        version: number;
        resolution: { resolutionId: string; choiceIndex: number };
      }>(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.bob,
        body: { commandId: "blocked-act", expectedVersion: 1, action: { type: "public_step" } },
      });
      expect(blockedAction.status).toBe(409);
      expect(blockedAction.body.error.code).toBe("STALE_VERSION");
      expect(blockedAction.body.resolution).toEqual({ resolutionId, choiceIndex: 0 });

      // Wrong resolutionId -> 409 STALE_VERSION.
      const wrongRes = await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.bob,
        body: { commandId: "wrong-res", resolutionId: "res_wrong", choiceIndex: 0, selected: ["opt_a"] },
      });
      expect(wrongRes.status).toBe(409);
      expect((wrongRes.body.error as { code: string }).code).toBe("STALE_VERSION");

      // Wrong choiceIndex -> 409 STALE_VERSION.
      const wrongIdx = await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.bob,
        body: { commandId: "wrong-idx", resolutionId, choiceIndex: 1, selected: ["opt_a"] },
      });
      expect(wrongIdx.status).toBe(409);
      expect((wrongIdx.body.error as { code: string }).code).toBe("STALE_VERSION");

      // Unknown top-level key on POST /matches -> 400 (matches OpenAPI additionalProperties: false).
      const unknownKey = await reqJson(srv.app, "POST", "/matches", {
        body: { seats: ["alice", "bob"], unexpected: true },
      });
      expect(unknownKey.status).toBe(400);

      // Invalid config on POST /matches -> 400.
      const badCfg = await reqJson(srv.app, "POST", "/matches", {
        body: { seats: ["alice", "bob"], config: { config: { synth: { unknownField: 1 } } } },
      });
      expect(badCfg.status).toBe(400);

      // Unknown top-level keys on commands, validate, and join -> 400 INVALID_REQUEST (never silently ignored).
      const extraCmd = await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.bob,
        body: { commandId: "extra-1", resolutionId, choiceIndex: 0, selected: ["opt_a"], bogus: 123 },
      });
      expect(extraCmd.status).toBe(400);
      expect((extraCmd.body.error as { code: string; params: { reason: string } }).code).toBe("INVALID_REQUEST");
      expect((extraCmd.body.error as { code: string; params: { reason: string } }).params.reason).toBe("unknown_field");

      const extraAct = await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.bob,
        body: { commandId: "extra-2", expectedVersion: 1, action: { type: "public_step" }, sneaky: true },
      });
      expect(extraAct.status).toBe(400);
      expect((extraAct.body.error as { code: string }).code).toBe("INVALID_REQUEST");

      const extraVal = await reqJson(srv.app, "POST", `/matches/${m.matchId}/validate`, {
        token: m.tokens.bob,
        body: { action: { type: "public_step" }, extra: 1 },
      });
      expect(extraVal.status).toBe(400);

      const extraJoin = await reqJson(srv.app, "POST", `/matches/${m.matchId}/join`, {
        body: { joinCode: "abc", extra: 1 },
      });
      expect(extraJoin.status).toBe(400);

      // Deeply nested action hitting cloneData MAX_DEPTH (64) wraps cleanly as 400 INVALID_REQUEST.
      let deep: Record<string, unknown> = { leaf: 1 };
      for (let i = 0; i < 80; i++) deep = { nested: deep };
      const deepCmd = await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.bob,
        body: { commandId: "deep-1", expectedVersion: 1, action: { type: "public_step", payload: deep } },
      });
      expect(deepCmd.status).toBe(400);
      expect((deepCmd.body.error as { code: string; params: { reason: string } }).code).toBe("INVALID_REQUEST");
      expect((deepCmd.body.error as { code: string; params: { reason: string } }).params.reason).toBe("DATA_BOUNDARY");
    } finally {
      srv.close();
    }

    // HTTP body size limit rejects oversized JSON payloads with 413 PAYLOAD_TOO_LARGE.
    const smallLimitSrv = createToyServer({ maxBodyBytes: 256 });
    try {
      const oversized = await reqJson(smallLimitSrv.app, "POST", "/matches", {
        body: { seats: ["alice", "bob"], config: { pad: "x".repeat(512) } },
      });
      expect(oversized.status).toBe(413);
      expect((oversized.body.error as { code: string }).code).toBe("PAYLOAD_TOO_LARGE");
    } finally {
      smallLimitSrv.close();
    }
  });

  test("untrusted client action fields return HTTP 422 with zero incidents and zero SSE resyncs", async () => {
    const eventBus = new InMemoryEventBus();
    const srv = createToyServer({ eventBus });
    try {
      const m = await setupJoinedMatch(srv.app, { plugins: ["synth"], seats: ["alice", "bob"] });
      const resyncs: StreamFrame[] = [];
      const unsub = eventBus.subscribe(m.matchId, "bob", (frame: StreamFrame) => {
        if (frame.type === "resync") resyncs.push(frame);
      });

      // Setup phase: malformed initial_commit payloads must reject cleanly (422), never 500/void.
      for (const [i, action] of [
        { type: "initial_commit", card: "bad key!" },
        { type: "initial_commit", card: {} },
      ].entries()) {
        const res = await reqJson<{ error: { kind: string; code: string } }>(
          srv.app,
          "POST",
          `/matches/${m.matchId}/commands`,
          { token: m.tokens.alice, body: { commandId: `bad-setup-${i}`, expectedVersion: 0, action } },
        );
        expect(res.status).toBe(422);
        expect(res.body.error.kind).toBe("rule");
      }

      // Complete setup legally to reach playing phase.
      for (const [i, seat] of (["alice", "bob"] as const).entries()) {
        const st = await reqJson<{ version: number; legalActions: Array<Record<string, unknown>> }>(
          srv.app,
          "GET",
          `/matches/${m.matchId}`,
          { token: m.tokens[seat] },
        );
        const { seat: _s, ...act } = st.body.legalActions[0]!;
        const ok = await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
          token: m.tokens[seat],
          body: { commandId: `setup-ok-${i}`, expectedVersion: st.body.version, action: act },
        });
        expect(ok.status).toBe(200);
      }

      // Find active player for playing phase.
      const stA = await reqJson<{ version: number; legalActions: Array<Record<string, unknown>> }>(
        srv.app,
        "GET",
        `/matches/${m.matchId}`,
        { token: m.tokens.alice },
      );
      const activeSeat = stA.body.legalActions.length > 0 ? "alice" : "bob";
      const version = stA.body.version;

      for (const [i, action] of [
        { type: "play", card: "bad key!" },
        { type: "play", card: {} },
        { type: "bank", card: "bad key!" },
        { type: "bank", card: [] },
        { type: "bank", card: "S999" },
        { type: "claim_pool" },
      ].entries()) {
        const res = await reqJson<{ error: { kind: string; code: string } }>(
          srv.app,
          "POST",
          `/matches/${m.matchId}/commands`,
          { token: m.tokens[activeSeat], body: { commandId: `bad-play-${i}`, expectedVersion: version, action } },
        );
        expect(res.status).toBe(422);
        expect(res.body.error.kind).toBe("rule");
      }

      expect(srv.service.getIncidents(m.matchId)).toEqual([]);
      expect(resyncs).toEqual([]);
      unsub();
    } finally {
      srv.close();
    }
  });
});
