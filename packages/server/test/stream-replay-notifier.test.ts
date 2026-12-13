import { describe, expect, test } from "bun:test";
import {
  PluginRegistry,
  ServerError,
  SqliteMatchStore,
  verifyReplayBundle,
  type ReplayBundle,
} from "../src/index.ts";
import {
  createToyServer,
  RecordingNotifier,
  reqJson,
  serverToyPlugin,
  setupJoinedMatch,
  SseTestClient,
} from "./fixtures.ts";

describe("Phase 3 — SSE streaming, per-seat monotonic streamSeq, replay gating, and offline notifier", () => {
  test("per-seat monotonic streamSeq has zero hidden-event gap leaks, strips raw seq, and hides opponent secrets", async () => {
    const srv = createToyServer();
    try {
      const m = await setupJoinedMatch(srv.app, { plugins: ["toy"] });

      const aliceSse = await SseTestClient.connect(srv.app, `/matches/${m.matchId}/stream`, m.tokens.alice!);
      const bobSse = await SseTestClient.connect(srv.app, `/matches/${m.matchId}/stream`, m.tokens.bob!);
      expect(aliceSse.status).toBe(200);
      expect(bobSse.status).toBe(200);

      const aliceInit = await aliceSse.client!.nextEvent();
      const bobInit = await bobSse.client!.nextEvent();
      expect(aliceInit.event).toBe("snapshot");
      expect(bobInit.event).toBe("snapshot");

      let expectedAliceSeq = aliceInit.id;
      let expectedBobSeq = bobInit.id;

      // Alice performs 2 secret_step actions (moves a card from deck to Alice's owner-only hand + updates Alice's owner-only secretNote).
      // Deck has count: "all" (so Bob sees the move from deck with card: null and to: null), while secretNote has visibility: "owner"
      // (so Bob MUST NOT receive any store event at all!).
      const aliceCardsSeen = new Set<string>();
      for (let i = 0; i < 2; i++) {
        const res = await reqJson<{ version: number; streamSeq: number }>(
          srv.app,
          "POST",
          `/matches/${m.matchId}/commands`,
          {
            token: m.tokens.alice,
            body: { commandId: `secret-${i}`, expectedVersion: i, action: { type: "secret_step" } },
          },
        );
        expect(res.status).toBe(200);

        // Alice receives 3 frames: move (with card id), store (secretNote), notice (resolution_committed).
        const aliceFrames = await aliceSse.client!.collect(3);
        for (const f of aliceFrames) {
          expectedAliceSeq += 1;
          expect(f.id).toBe(expectedAliceSeq);
          // Raw kernel seq must never appear on redacted event payloads.
          if (f.event === "event") {
            const ev = f.data.event as Record<string, unknown>;
            expect("seq" in ev).toBe(false);
            if (ev.type === "move" && typeof ev.card === "string") {
              aliceCardsSeen.add(ev.card);
            }
          }
        }
        expect(aliceFrames.map((f) => f.event)).toEqual(["event", "event", "notice"]);
        expect(res.body.streamSeq).toBe(expectedAliceSeq);

        // Bob receives ONLY 2 frames: move (with card: null, to: null) + notice (resolution_committed).
        // The hidden secretNote store event is OMITTED, and Bob's streamSeq advances strictly by +1/+1 with ZERO gaps!
        const bobFrames = await bobSse.client!.collect(2);
        for (const f of bobFrames) {
          expectedBobSeq += 1;
          expect(f.id).toBe(expectedBobSeq);
          const json = JSON.stringify(f);
          expect(json).not.toContain("secretNote");
          for (const secretCard of aliceCardsSeen) {
            expect(json).not.toContain(secretCard);
          }
          if (f.event === "event") {
            const ev = f.data.event as Record<string, unknown>;
            expect("seq" in ev).toBe(false);
            expect(ev.card).toBeNull();
            expect(ev.to).toBeNull();
          }
        }
        expect(bobFrames.map((f) => f.event)).toEqual(["event", "notice"]);
      }

      // Alice's head streamSeq strictly exceeds Bob's because Alice saw her private store events,
      // yet both streams had strictly consecutive IDs with zero gaps.
      expect(expectedAliceSeq).toBeGreaterThan(expectedBobSeq);

      await aliceSse.client!.close();
      await bobSse.client!.close();
    } finally {
      srv.close();
    }
  });

  test("Last-Event-ID replays exact gap with zero duplicates/gaps, and emits resync across voids or stale cursors", async () => {
    const srv = createToyServer();
    try {
      const m = await setupJoinedMatch(srv.app, { plugins: ["toy"] });

      // Bob connects, reads initial snapshot, then disconnects at cursor K.
      const bob1 = await SseTestClient.connect(srv.app, `/matches/${m.matchId}/stream`, m.tokens.bob!);
      const snap = await bob1.client!.nextEvent();
      const cursorK = snap.id;
      await bob1.client!.close();

      // While Bob is offline, Alice and Bob commit 2 public_step actions.
      await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: { commandId: "p1", expectedVersion: 0, action: { type: "public_step" } },
      });
      await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.bob,
        body: { commandId: "p2", expectedVersion: 1, action: { type: "public_step" } },
      });

      // Bob reconnects with Last-Event-ID: cursorK -> receives ONLY gap frames (each public_step emits move + turn store + notice = 3 frames x 2 = 6).
      const bob2 = await SseTestClient.connect(srv.app, `/matches/${m.matchId}/stream`, m.tokens.bob!, cursorK);
      expect(bob2.status).toBe(200);
      const replayed = await bob2.client!.collect(6);
      expect(replayed.map((f) => f.id)).toEqual([
        cursorK + 1,
        cursorK + 2,
        cursorK + 3,
        cursorK + 4,
        cursorK + 5,
        cursorK + 6,
      ]);
      expect(replayed.every((f) => f.event !== "snapshot" && f.event !== "resync")).toBe(true);

      // Next live event arrives seamlessly at cursorK + 7.
      await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: { commandId: "p3", expectedVersion: 2, action: { type: "public_step" } },
      });
      const live = await bob2.client!.collect(3);
      expect(live.map((f) => f.id)).toEqual([cursorK + 7, cursorK + 8, cursorK + 9]);
      const preVoidCursor = live[2]!.id;
      await bob2.client!.close();

      // While Bob is offline, Bob opens chain_fault, then answers -> voids! Then Bob commits a normal public_step.
      const openFault = await reqJson<{ resolution: { resolutionId: string; choiceIndex: number } }>(
        srv.app,
        "POST",
        `/matches/${m.matchId}/commands`,
        {
          token: m.tokens.bob,
          body: { commandId: "cf-open", expectedVersion: 3, action: { type: "chain_fault" } },
        },
      );
      await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.bob,
        body: {
          commandId: "cf-ans",
          resolutionId: openFault.body.resolution.resolutionId,
          choiceIndex: 0,
          selected: ["trigger_fault"],
        },
      });
      await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.bob,
        body: { commandId: "p4", expectedVersion: 3, action: { type: "public_step" } },
      });

      // Bob reconnects with preVoidCursor -> gap spans a voided chain, so server emits ONE resync snapshot at current head!
      const bob3 = await SseTestClient.connect(srv.app, `/matches/${m.matchId}/stream`, m.tokens.bob!, preVoidCursor);
      const resyncFrame = await bob3.client!.nextEvent();
      expect(resyncFrame.event).toBe("resync");
      expect(resyncFrame.data.reason).toBe("resolution_voided");
      expect(resyncFrame.data.version).toBe(4);
      expect(resyncFrame.id).toBe(srv.store.getLatestStreamSeq(m.matchId, "bob"));
      await bob3.client!.close();

      // Stale / future / invalid Last-Event-ID -> resync with reason: "stale_cursor".
      const bobFuture = await SseTestClient.connect(srv.app, `/matches/${m.matchId}/stream`, m.tokens.bob!, 999999);
      const f1 = await bobFuture.client!.nextEvent();
      expect(f1.event).toBe("resync");
      expect(f1.data.reason).toBe("stale_cursor");
      await bobFuture.client!.close();

      const bobGarbage = await SseTestClient.connect(srv.app, `/matches/${m.matchId}/stream`, m.tokens.bob!, "not-a-num");
      const f2 = await bobGarbage.client!.nextEvent();
      expect(f2.event).toBe("resync");
      expect(f2.data.reason).toBe("stale_cursor");
      await bobGarbage.client!.close();
    } finally {
      srv.close();
    }
  });

  test("participant-gated finished replay: refused mid-game and to non-participants, verified after finish, detects drift/mismatch", async () => {
    const store = new SqliteMatchStore(":memory:");
    const registry = new PluginRegistry({ plugins: [serverToyPlugin()] });
    const srv = createToyServer();
    // Use a separate server with direct store access to test tampering cleanly.
    const srv2 = createToyServer();
    try {
      const m1 = await setupJoinedMatch(srv.app, { plugins: ["toy"] });
      const m2 = await setupJoinedMatch(srv.app, { plugins: ["toy"] });

      // Mid-game replay is refused (409 MATCH_NOT_FINISHED) even for participants!
      const midGame = await reqJson(srv.app, "GET", `/matches/${m1.matchId}/replay`, { token: m1.tokens.alice });
      expect(midGame.status).toBe(409);
      expect((midGame.body.error as { code: string }).code).toBe("MATCH_NOT_FINISHED");
      expect(midGame.rawText).not.toContain("seed");

      // Play one public step + finish match.
      await reqJson(srv.app, "POST", `/matches/${m1.matchId}/commands`, {
        token: m1.tokens.alice,
        body: { commandId: "step-1", expectedVersion: 0, action: { type: "public_step" } },
      });
      await reqJson(srv.app, "POST", `/matches/${m1.matchId}/commands`, {
        token: m1.tokens.bob,
        body: { commandId: "win-1", expectedVersion: 1, action: { type: "win" } },
      });

      // Even AFTER finish, unauthenticated (401) and non-participant m2 token (403) are refused!
      expect((await reqJson(srv.app, "GET", `/matches/${m1.matchId}/replay`)).status).toBe(401);
      expect(
        (await reqJson(srv.app, "GET", `/matches/${m1.matchId}/replay`, { token: m2.tokens.alice })).status,
      ).toBe(403);

      // Participant (Alice) gets verified replay bundle with seed and full committed commands.
      const rep = await reqJson<ReplayBundle>(srv.app, "GET", `/matches/${m1.matchId}/replay`, {
        token: m1.tokens.alice,
      });
      expect(rep.status).toBe(200);
      expect(rep.body.matchId).toBe(m1.matchId);
      expect(rep.body.status.finished).toBe(true);
      expect(rep.body.status.winners).toEqual(["bob"]);
      expect(rep.body.commands.length).toBe(2);
      expect(typeof rep.body.seed).toBe("string");
      expect(rep.body.seed.length).toBeGreaterThan(0);

      // Independent replay verification succeeds with matching registry.
      const replayedState = verifyReplayBundle(registry, rep.body);
      expect(replayedState.status.finished).toBe(true);
      expect(replayedState.version).toBe(2);

      // Independent replay verification fails closed with RULESET_MISMATCH under a different plugin codeHash.
      const wrongRegistry = new PluginRegistry({ plugins: [serverToyPlugin({ codeHash: "different-hash" })] });
      expect(() => verifyReplayBundle(wrongRegistry, rep.body)).toThrow(ServerError);
      try {
        verifyReplayBundle(wrongRegistry, rep.body);
      } catch (err) {
        expect((err as ServerError).code).toBe("RULESET_MISMATCH");
      }

      // Tampering with commands.state_hash_after in SQLite causes GET /replay to fail closed with 500 REPLAY_DRIFT!
      const sqliteStore = srv.store as SqliteMatchStore;
      sqliteStore.db
        .query("UPDATE commands SET state_hash_after = 'tampered' WHERE match_id = ? AND seq = 1")
        .run(m1.matchId);
      const drifted = await reqJson(srv.app, "GET", `/matches/${m1.matchId}/replay`, { token: m1.tokens.alice });
      expect(drifted.status).toBe(500);
      expect((drifted.body.error as { code: string }).code).toBe("REPLAY_DRIFT");
    } finally {
      store.close();
      srv.close();
      srv2.close();
    }
  });

  test("offline Notifier fires your_turn, choice_requested, and game_finished without hidden info, suppressed when connected", async () => {
    const notifier = new RecordingNotifier();
    const srv = createToyServer({ notifier });
    try {
      const m = await setupJoinedMatch(srv.app, { plugins: ["toy"] });

      // Connect Alice to SSE; leave Bob offline.
      const aliceSse = await SseTestClient.connect(srv.app, `/matches/${m.matchId}/stream`, m.tokens.alice!);
      await aliceSse.client!.nextEvent(); // snapshot
      notifier.clear();

      // Alice opens chain (choice 0 is Alice who is online -> NO notification).
      const c0 = await reqJson<{ resolution: { resolutionId: string; choiceIndex: number } }>(
        srv.app,
        "POST",
        `/matches/${m.matchId}/commands`,
        {
          token: m.tokens.alice,
          body: { commandId: "n-c0", expectedVersion: 0, action: { type: "chain" } },
        },
      );
      expect(notifier.events.length).toBe(0);

      // Alice answers choice 0 -> choice 1 belongs to Bob (offline) -> choice_requested notification for Bob!
      await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: {
          commandId: "n-c1",
          resolutionId: c0.body.resolution.resolutionId,
          choiceIndex: 0,
          selected: ["opt_a"],
        },
      });
      expect(notifier.events.length).toBe(1);
      expect(notifier.events[0]).toMatchObject({
        matchId: m.matchId,
        seat: "bob",
        type: "choice_requested",
        version: 0,
      });
      // Strictly no hidden info keys in notification event.
      expect(Object.keys(notifier.events[0]!).sort()).toEqual(["at", "matchId", "seat", "streamSeq", "type", "version"]);

      // Bob answers choice 1 -> turn advances to Bob (same seat as command sender -> no self your_turn).
      notifier.clear();
      await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.bob,
        body: {
          commandId: "n-c2",
          resolutionId: c0.body.resolution.resolutionId,
          choiceIndex: 1,
          selected: ["resp_y"],
        },
      });
      expect(notifier.events.length).toBe(0);

      // Bob opens chain_resume (asks Alice a choice, then returns turn to offline Bob for action 2).
      // Alice is connected so no choice_requested; when Alice answers, offline Bob MUST get your_turn resume alert!
      const resumeOpen = await reqJson<{ resolution: { resolutionId: string; choiceIndex: number } }>(
        srv.app,
        "POST",
        `/matches/${m.matchId}/commands`,
        {
          token: m.tokens.bob,
          body: { commandId: "n-resume-open", expectedVersion: 1, action: { type: "chain_resume" } },
        },
      );
      expect(resumeOpen.status).toBe(200);
      expect(notifier.events.length).toBe(0);

      await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: {
          commandId: "n-resume-ans",
          resolutionId: resumeOpen.body.resolution.resolutionId,
          choiceIndex: 0,
          selected: ["done"],
        },
      });
      expect(notifier.events.length).toBe(1);
      expect(notifier.events[0]).toMatchObject({ matchId: m.matchId, seat: "bob", type: "your_turn", version: 2 });
      notifier.clear();

      // Bob takes public_step -> turn passes to Alice (online) -> suppressed!
      await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.bob,
        body: { commandId: "n-p1", expectedVersion: 2, action: { type: "public_step" } },
      });
      expect(notifier.events.length).toBe(0);

      // Alice takes public_step -> turn passes to Bob (offline) -> your_turn for Bob!
      await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: { commandId: "n-p2", expectedVersion: 3, action: { type: "public_step" } },
      });
      expect(notifier.events.length).toBe(1);
      expect(notifier.events[0]).toMatchObject({ matchId: m.matchId, seat: "bob", type: "your_turn", version: 4 });

      // Bob connects to SSE, Alice disconnects; Bob wins -> game_finished ONLY for Alice (offline)!
      const bobSse = await SseTestClient.connect(srv.app, `/matches/${m.matchId}/stream`, m.tokens.bob!);
      await bobSse.client!.nextEvent();
      await aliceSse.client!.close();
      notifier.clear();

      await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.bob,
        body: { commandId: "n-win", expectedVersion: 4, action: { type: "win" } },
      });
      expect(notifier.events.length).toBe(1);
      expect(notifier.events[0]).toMatchObject({
        matchId: m.matchId,
        seat: "alice",
        type: "game_finished",
        version: 5,
      });

      // Push subscriptions CRUD scoped to authenticated seat + HTTPS endpoint validation + query-param DELETE.
      const badScheme = await reqJson(srv.app, "POST", `/matches/${m.matchId}/push-subscriptions`, {
        token: m.tokens.alice,
        body: { endpoint: "http://insecure.example/1", keys: { p256dh: "abc" } },
      });
      expect(badScheme.status).toBe(400);
      expect((badScheme.body.error as { code: string }).code).toBe("INVALID_REQUEST");

      const badUrl = await reqJson(srv.app, "POST", `/matches/${m.matchId}/push-subscriptions`, {
        token: m.tokens.alice,
        body: { endpoint: "not-a-url", keys: { p256dh: "abc" } },
      });
      expect(badUrl.status).toBe(400);

      const badExtra = await reqJson(srv.app, "POST", `/matches/${m.matchId}/push-subscriptions`, {
        token: m.tokens.alice,
        body: { endpoint: "https://push.example/alice-1", keys: { p256dh: "abc" }, extra: 1 },
      });
      expect(badExtra.status).toBe(400);

      const subRes = await reqJson<{ id: string; seat: string; endpoint: string }>(
        srv.app,
        "POST",
        `/matches/${m.matchId}/push-subscriptions`,
        {
          token: m.tokens.alice,
          body: { endpoint: "https://push.example/alice-1", keys: { p256dh: "abc", auth: "def" } },
        },
      );
      expect(subRes.status).toBe(200);
      expect(subRes.body.seat).toBe("alice");
      expect(srv.store.listPushSubscriptions(m.matchId, "alice").length).toBe(1);
      expect(srv.store.listPushSubscriptions(m.matchId, "bob").length).toBe(0);

      const delMissing = await reqJson(srv.app, "DELETE", `/matches/${m.matchId}/push-subscriptions`, {
        token: m.tokens.alice,
      });
      expect(delMissing.status).toBe(400);

      const delRes = await reqJson<{ removed: boolean }>(
        srv.app,
        "DELETE",
        `/matches/${m.matchId}/push-subscriptions?endpoint=${encodeURIComponent("https://push.example/alice-1")}`,
        { token: m.tokens.alice },
      );
      expect(delRes.status).toBe(200);
      expect(delRes.body.removed).toBe(true);
      expect(srv.store.listPushSubscriptions(m.matchId, "alice").length).toBe(0);

      await bobSse.client!.close();
    } finally {
      srv.close();
    }
  });

  test("async-rejecting Notifier never causes unhandledRejection and 4-player simultaneous setup avoids duplicate your_turn alerts", async () => {
    // 1. Async-rejecting notifier must not trigger unhandledRejection or abort commit.
    let unhandled: unknown = null;
    const onUnhandled = (reason: unknown) => {
      unhandled = reason;
    };
    process.on("unhandledRejection", onUnhandled);
    const asyncFailNotifier = {
      async notify() {
        throw new Error("push_provider_down");
      },
    };
    const srvFail = createToyServer({ notifier: asyncFailNotifier });
    try {
      const m = await setupJoinedMatch(srvFail.app, { plugins: ["toy"] });
      const res = await reqJson<{ version: number }>(srvFail.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: { commandId: "async-notif-1", expectedVersion: 0, action: { type: "public_step" } },
      });
      expect(res.status).toBe(200);
      expect(res.body.version).toBe(1);
      // Wait a turn of the event loop to verify no unhandledRejection fired.
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toBeNull();
    } finally {
      process.off("unhandledRejection", onUnhandled);
      srvFail.close();
    }

    // 2. 4-player simultaneous initial_commit: zero duplicate your_turn alerts as Seats 1-3 commit;
    //    at most one your_turn on the 0 -> >0 transition when normal turns begin.
    const notifier = new RecordingNotifier();
    const srv4 = createToyServer({ notifier });
    try {
      const seats = ["p1", "p2", "p3", "p4"];
      const m = await setupJoinedMatch(srv4.app, { seats });
      notifier.clear();

      for (let i = 0; i < 3; i++) {
        const seat = seats[i]!;
        const snap = await reqJson<{ version: number; legalActions: Array<{ type: string; card?: string }> }>(
          srv4.app,
          "GET",
          `/matches/${m.matchId}`,
          { token: m.tokens[seat] },
        );
        const commitAct = snap.body.legalActions.find((a) => a.type === "initial_commit")!;
        const res = await reqJson(srv4.app, "POST", `/matches/${m.matchId}/commands`, {
          token: m.tokens[seat],
          body: { commandId: `m-${seat}`, expectedVersion: snap.body.version, action: commitAct },
        });
        expect(res.status).toBe(200);
      }
      // None of p2/p3/p4 transitioned 0 -> >0 while p1-p3 committed -> zero duplicate your_turn alerts!
      expect(notifier.events.length).toBe(0);

      // Final seat p4 commits -> phase transitions to turns; whichever seat starts (if != p4) gets ONE your_turn.
      const p4Snap = await reqJson<{ version: number; legalActions: Array<{ type: string; card?: string }> }>(
        srv4.app,
        "GET",
        `/matches/${m.matchId}`,
        { token: m.tokens.p4 },
      );
      const p4Commit = p4Snap.body.legalActions.find((a) => a.type === "initial_commit")!;
      const p4Res = await reqJson(srv4.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.p4,
        body: { commandId: "m-p4", expectedVersion: p4Snap.body.version, action: p4Commit },
      });
      expect(p4Res.status).toBe(200);

      // Find which seat now has legal actions (the first player).
      let firstPlayer: string | null = null;
      for (const seat of seats) {
        const snap = await reqJson<{ legalActions: unknown[] }>(srv4.app, "GET", `/matches/${m.matchId}`, {
          token: m.tokens[seat],
        });
        if (snap.body.legalActions.length > 0) firstPlayer = seat;
      }
      expect(firstPlayer).not.toBeNull();
      if (firstPlayer === "p4") {
        expect(notifier.events.length).toBe(0);
      } else {
        expect(notifier.events.length).toBe(1);
        expect(notifier.events[0]).toMatchObject({ matchId: m.matchId, seat: firstPlayer, type: "your_turn" });
      }
    } finally {
      srv4.close();
    }
  });
});
