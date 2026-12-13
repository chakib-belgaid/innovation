import { describe, expect, test } from "bun:test";
import { hashData, type Ctx, type Json, type NativePluginBundle } from "@innovation/engine";
import {
  createServer,
  InMemoryEventBus,
  PluginRegistry,
  ServerError,
  SqliteMatchStore,
  type MatchStore,
  type StreamFrame,
} from "../src/index.ts";
import {
  createToyServer,
  RecordingNotifier,
  reqJson,
  serverToyPlugin,
  setupJoinedMatch,
  SseTestClient,
  withTempDb,
} from "./fixtures.ts";

describe("Phase 3 — restart rehydration, previewHash drift, RULESET_MISMATCH, atomicity, and commit-before-fan-out", () => {
  test("real SQLite restart mid-resolution rehydrates exact resolution/pending/previewHash with zero duplicate provisional events", async () => {
    await withTempDb(async (dbPath) => {
      // Boot #1: open a 2-step chain, answer step 0, suspend at step 1 (waiting on Bob).
      const srv1 = createToyServer({ dbPath });
      const m = await setupJoinedMatch(srv1.app, { plugins: ["toy"] });

      const step0 = await reqJson<{
        version: number;
        streamSeq: number;
        resolution: { resolutionId: string; choiceIndex: number };
      }>(srv1.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: { commandId: "chain-start", expectedVersion: 0, action: { type: "chain" } },
      });
      expect(step0.status).toBe(200);
      expect(step0.body.version).toBe(0);
      expect(step0.body.resolution.choiceIndex).toBe(0);

      const step1 = await reqJson<{
        version: number;
        streamSeq: number;
        resolution: { resolutionId: string; choiceIndex: number };
      }>(srv1.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: {
          commandId: "chain-ans-0",
          resolutionId: step0.body.resolution.resolutionId,
          choiceIndex: 0,
          selected: ["opt_a"],
        },
      });
      expect(step1.status).toBe(200);
      expect(step1.body.version).toBe(0);
      expect(step1.body.resolution).toEqual({
        resolutionId: step0.body.resolution.resolutionId,
        choiceIndex: 1,
      });

      const openBefore = srv1.store.getOpenResolution(m.matchId)!;
      const aliceSeqBefore = srv1.store.getLatestStreamSeq(m.matchId, "alice");
      const bobSeqBefore = srv1.store.getLatestStreamSeq(m.matchId, "bob");
      const eventCountBefore = srv1.store.getSeatEventsAfter(m.matchId, "alice", 0).length;
      srv1.close();

      // Boot #2: fresh server instance against the exact same SQLite file.
      const srv2 = createToyServer({ dbPath });
      try {
        const rehydrated = await srv2.service.rehydrateOpenMatches();
        expect(rehydrated).toEqual([{ matchId: m.matchId, status: "rehydrated" }]);

        // Zero duplicate provisional events persisted on restart!
        expect(srv2.store.getLatestStreamSeq(m.matchId, "alice")).toBe(aliceSeqBefore);
        expect(srv2.store.getLatestStreamSeq(m.matchId, "bob")).toBe(bobSeqBefore);
        expect(srv2.store.getSeatEventsAfter(m.matchId, "alice", 0).length).toBe(eventCountBefore);
        expect(srv2.store.getOpenResolution(m.matchId)?.previewHash).toBe(openBefore.previewHash);

        // Bob sees his pending choice with full options; Alice sees non-chooser summary only.
        const bobSnap = await reqJson<{
          version: number;
          resolution: { resolutionId: string; choiceIndex: number };
          view: { provisional: boolean; pending: { own: boolean; seat: string; prompt: string; options?: unknown[] } };
        }>(srv2.app, "GET", `/matches/${m.matchId}`, { token: m.tokens.bob });
        expect(bobSnap.status).toBe(200);
        expect(bobSnap.body.resolution).toEqual({ resolutionId: openBefore.resolutionId, choiceIndex: 1 });
        expect(bobSnap.body.view.provisional).toBe(true);
        expect(bobSnap.body.view.pending.own).toBe(true);
        expect(bobSnap.body.view.pending.options?.length).toBe(2);

        const aliceSnap = await reqJson<{
          view: { pending: { own: boolean; seat: string; options?: unknown[] } };
        }>(srv2.app, "GET", `/matches/${m.matchId}`, { token: m.tokens.alice });
        expect(aliceSnap.body.view.pending.own).toBe(false);
        expect(aliceSnap.body.view.pending.options).toBeUndefined();

        // Bob completes choice 1 -> chain commits cleanly!
        const finalStep = await reqJson<{
          version: number;
          resolution: null;
          view: { provisional: boolean; pending: null };
        }>(srv2.app, "POST", `/matches/${m.matchId}/commands`, {
          token: m.tokens.bob,
          body: {
            commandId: "chain-ans-1",
            resolutionId: openBefore.resolutionId,
            choiceIndex: 1,
            selected: ["resp_x"],
          },
        });
        expect(finalStep.status).toBe(200);
        expect(finalStep.body.version).toBe(1);
        expect(finalStep.body.resolution).toBeNull();
        expect(finalStep.body.view.provisional).toBe(false);
        expect(srv2.store.getOpenResolution(m.matchId)).toBeNull();

        const commands = srv2.store.getCommands(m.matchId);
        expect(commands.length).toBe(1);
        expect(commands[0]!.answers).toEqual([["opt_a"], ["resp_x"]]);
      } finally {
        srv2.close();
      }
    });
  });

  test("previewHash drift on restart fails closed with NONDETERMINISM, clears open_resolutions, writes incident, and resyncs SSE", async () => {
    await withTempDb(async (dbPath) => {
      // Boot #1 with nondeterministic counter = 0 (first run produces params { run: 1 }).
      const srv1 = createToyServer({ dbPath, toyOptions: { nondetCounter: { count: 0 } } });
      const m = await setupJoinedMatch(srv1.app, { plugins: ["toy"] });
      const preSnap = srv1.store.getLatestSnapshot(m.matchId)!;

      const opened = await reqJson<{
        streamSeq: number;
        resolution: { resolutionId: string; choiceIndex: number };
      }>(srv1.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: { commandId: "nd-1", expectedVersion: 0, action: { type: "nondet_chain" } },
      });
      expect(opened.status).toBe(200);
      const aliceSeqMidChain = opened.body.streamSeq;
      srv1.close();

      // Boot #2 with nondeterministic counter starting at 99 (reopen produces params { run: 100 } != previewHash!).
      const srv2 = createToyServer({ dbPath, toyOptions: { nondetCounter: { count: 99 } } });
      try {
        const rehydrated = await srv2.service.rehydrateOpenMatches();
        expect(rehydrated).toEqual([{ matchId: m.matchId, status: "voided_on_drift" }]);

        // Open resolution cleared, committed state untouched, incident logged with NONDETERMINISM.
        expect(srv2.store.getOpenResolution(m.matchId)).toBeNull();
        expect(srv2.store.getLatestSnapshot(m.matchId)!.stateHash).toBe(preSnap.stateHash);

        const incidents = srv2.service.getIncidents(m.matchId);
        expect(incidents.length).toBe(1);
        expect(incidents[0]!.error.code).toBe("NONDETERMINISM");
        expect(incidents[0]!.resolutionId).toBe(opened.body.resolution.resolutionId);

        // Attempting to answer the drifted resolution gets 409 STALE_VERSION.
        const staleAns = await reqJson(srv2.app, "POST", `/matches/${m.matchId}/commands`, {
          token: m.tokens.alice,
          body: {
            commandId: "nd-ans",
            resolutionId: opened.body.resolution.resolutionId,
            choiceIndex: 0,
            selected: ["ok"],
          },
        });
        expect(staleAns.status).toBe(409);
        expect((staleAns.body.error as { code: string }).code).toBe("STALE_VERSION");

        // Reconnecting SSE from the pre-restart mid-chain Last-Event-ID gets a resync frame!
        const sse = await SseTestClient.connect(
          srv2.app,
          `/matches/${m.matchId}/stream`,
          m.tokens.alice!,
          aliceSeqMidChain,
        );
        expect(sse.status).toBe(200);
        const frame = await sse.client!.nextEvent();
        expect(frame.event).toBe("resync");
        expect(frame.data.reason).toBe("resolution_voided");
        expect(frame.data.resolution).toBeNull();
        expect(frame.data.version).toBe(0);
        await sse.client!.close();
      } finally {
        srv2.close();
      }
    });
  });

  test("injected PluginRegistry fails closed with RULESET_MISMATCH on restart when codeHash changes or plugin is missing", async () => {
    await withTempDb(async (dbPath) => {
      const srv1 = createToyServer({ dbPath, toyOptions: { codeHash: "toy-v1" } });
      const m = await setupJoinedMatch(srv1.app, { plugins: ["toy"] });
      srv1.close();

      // Restart with changed plugin codeHash -> every match endpoint fails closed with 500 RULESET_MISMATCH.
      const srv2 = createToyServer({ dbPath, toyOptions: { codeHash: "toy-v2-changed" } });
      try {
        const g = await reqJson(srv2.app, "GET", `/matches/${m.matchId}`, { token: m.tokens.alice });
        expect(g.status).toBe(500);
        expect((g.body.error as { code: string }).code).toBe("RULESET_MISMATCH");

        const cmd = await reqJson(srv2.app, "POST", `/matches/${m.matchId}/commands`, {
          token: m.tokens.alice,
          body: { commandId: "c1", expectedVersion: 0, action: { type: "public_step" } },
        });
        expect(cmd.status).toBe(500);
        expect((cmd.body.error as { code: string }).code).toBe("RULESET_MISMATCH");

        const sse = await SseTestClient.connect(srv2.app, `/matches/${m.matchId}/stream`, m.tokens.alice!);
        expect(sse.status).toBe(500);
        expect((sse.errorBody?.error as { code: string }).code).toBe("RULESET_MISMATCH");
      } finally {
        srv2.close();
      }

      // Restart with missing "toy" plugin (default registry is empty) -> RULESET_MISMATCH.
      const srv3 = createServer({ dbPath });
      try {
        const g = await reqJson(srv3.app, "GET", `/matches/${m.matchId}`, { token: m.tokens.alice });
        expect(g.status).toBe(500);
        expect((g.body.error as { code: string }).code).toBe("RULESET_MISMATCH");
      } finally {
        srv3.close();
      }
    });
  });

  test("injected faults at depth 0 and mid-chain void atomically, preserve committed state, record incident, and resync live SSE", async () => {
    const srv = createToyServer();
    try {
      const m = await setupJoinedMatch(srv.app, { plugins: ["toy"] });
      const preHash = hashData(srv.store.getLatestSnapshot(m.matchId)!.state as unknown as Json);

      // Connect Bob to live SSE stream and consume initial snapshot.
      const bobSse = await SseTestClient.connect(srv.app, `/matches/${m.matchId}/stream`, m.tokens.bob!);
      expect(bobSse.status).toBe(200);
      const initSnap = await bobSse.client!.nextEvent();
      expect(initSnap.event).toBe("snapshot");

      // Depth-0 fault on submit.
      const d0 = await reqJson<{
        resolutionVoided: boolean;
        incidentId: string;
        version: number;
        error: { code: string };
      }>(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: { commandId: "fault-d0", expectedVersion: 0, action: { type: "fault_now" } },
      });
      expect(d0.status).toBe(500);
      expect(d0.body.resolutionVoided).toBe(true);
      expect(d0.body.error.code).toBe("HANDLER_ERROR");
      expect(d0.body.version).toBe(0);
      expect(hashData(srv.store.getLatestSnapshot(m.matchId)!.state as unknown as Json)).toBe(preHash);

      // Live SSE receives resync for depth-0 void.
      const d0Resync = await bobSse.client!.nextEvent();
      expect(d0Resync.event).toBe("resync");
      expect(d0Resync.data.reason).toBe("resolution_voided");

      // Retrying depth-0 faulted commandId replays exact stored 500 response + replayed: true (no duplicate incident).
      const d0Retry = await reqJson<{ replayed: boolean; incidentId: string }>(
        srv.app,
        "POST",
        `/matches/${m.matchId}/commands`,
        {
          token: m.tokens.alice,
          body: { commandId: "fault-d0", expectedVersion: 0, action: { type: "fault_now" } },
        },
      );
      expect(d0Retry.status).toBe(500);
      expect(d0Retry.body.replayed).toBe(true);
      expect(d0Retry.body.incidentId).toBe(d0.body.incidentId);
      expect(srv.service.getIncidents(m.matchId).length).toBe(1);

      // Mid-chain fault: open chain_fault (emits provisional public move + choice_requested), then answer -> throws!
      const openFault = await reqJson<{ resolution: { resolutionId: string; choiceIndex: number } }>(
        srv.app,
        "POST",
        `/matches/${m.matchId}/commands`,
        {
          token: m.tokens.alice,
          body: { commandId: "fault-mid-open", expectedVersion: 0, action: { type: "chain_fault" } },
        },
      );
      expect(openFault.status).toBe(200);
      const prov1 = await bobSse.client!.nextEvent();
      const prov2 = await bobSse.client!.nextEvent();
      expect(prov1.event).toBe("event");
      expect(prov1.data.provisional).toBe(true);
      expect(prov2.event).toBe("notice");
      expect(prov2.data.provisional).toBe(true);

      const midAns = await reqJson<{
        resolutionVoided: boolean;
        incidentId: string;
        version: number;
        resolution: null;
      }>(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: {
          commandId: "fault-mid-ans",
          resolutionId: openFault.body.resolution.resolutionId,
          choiceIndex: 0,
          selected: ["trigger_fault"],
        },
      });
      expect(midAns.status).toBe(500);
      expect(midAns.body.resolutionVoided).toBe(true);
      expect(midAns.body.version).toBe(0);
      expect(midAns.body.resolution).toBeNull();

      // Committed state equals pre-action state; open_resolutions cleared; 2 incidents recorded.
      expect(srv.store.getOpenResolution(m.matchId)).toBeNull();
      expect(srv.store.getCommands(m.matchId).length).toBe(0);
      expect(hashData(srv.store.getLatestSnapshot(m.matchId)!.state as unknown as Json)).toBe(preHash);
      expect(srv.service.getIncidents(m.matchId).length).toBe(2);

      // Live SSE receives resync settling the voided provisional chain!
      const midResync = await bobSse.client!.nextEvent();
      expect(midResync.event).toBe("resync");
      expect(midResync.data.reason).toBe("resolution_voided");
      expect(midResync.data.version).toBe(0);
      expect((midResync.data.view as { provisional: boolean }).provisional).toBe(false);

      await bobSse.client!.close();
    } finally {
      srv.close();
    }
  });

  test("commit-before-fan-out: a storage commit failure emits zero SSE frames, zero notifications, and leaves memory unchanged", async () => {
    const rawStore = new SqliteMatchStore(":memory:");
    let failNextPersist = false;
    const wrappedStore: MatchStore = new Proxy(rawStore, {
      get(target, prop, receiver) {
        if (prop === "persistCommit" || prop === "persistPending") {
          return (...args: unknown[]) => {
            if (failNextPersist) {
              failNextPersist = false;
              throw new ServerError("INTERNAL_ERROR", 500, { reason: "simulated_disk_full" });
            }
            return (target[prop] as (...a: unknown[]) => unknown)(...args);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const bus = new InMemoryEventBus();
    const notifier = new RecordingNotifier();
    const registry = new PluginRegistry({ plugins: [serverToyPlugin()] });
    const srv = createServer({ store: wrappedStore, eventBus: bus, notifier, registry });

    try {
      const m = await setupJoinedMatch(srv.app, { plugins: ["toy"] });

      const receivedFrames: StreamFrame[] = [];
      const unsub = bus.subscribe(m.matchId, "alice", (f) => receivedFrames.push(f));
      notifier.clear();

      // Simulate DB commit failure on persistCommit.
      failNextPersist = true;
      const failed = await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: { commandId: "will-fail-commit", expectedVersion: 0, action: { type: "public_step" } },
      });
      expect(failed.status).toBe(500);

      // Zero frames fanned out, zero notifications fired, in-memory match still at version 0!
      expect(receivedFrames.length).toBe(0);
      expect(notifier.events.length).toBe(0);
      const snap = await reqJson<{ version: number }>(srv.app, "GET", `/matches/${m.matchId}`, {
        token: m.tokens.alice,
      });
      expect(snap.body.version).toBe(0);

      // Retrying the same commandId after DB recovers succeeds cleanly (since failed tx rolled back).
      const recovered = await reqJson<{ version: number }>(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: { commandId: "will-fail-commit", expectedVersion: 0, action: { type: "public_step" } },
      });
      expect(recovered.status).toBe(200);
      expect(recovered.body.version).toBe(1);
      expect(receivedFrames.length).toBeGreaterThan(0);
      expect(notifier.events.some((e) => e.seat === "bob" && e.type === "your_turn")).toBe(true);

      unsub();
    } finally {
      srv.close();
    }
  });

  test("rebuildable snapshots & lazy reopen with DB-tampered preview_hash fail closed cleanly", async () => {
    await withTempDb(async (dbPath) => {
      const srv1 = createToyServer({ dbPath });
      const m = await setupJoinedMatch(srv1.app, { plugins: ["toy"] });

      // Commit 2 actions, then open a chain.
      await reqJson(srv1.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: { commandId: "s1", expectedVersion: 0, action: { type: "public_step" } },
      });
      await reqJson(srv1.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.bob,
        body: { commandId: "s2", expectedVersion: 1, action: { type: "public_step" } },
      });
      await reqJson(srv1.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: { commandId: "s3-open", expectedVersion: 2, action: { type: "chain" } },
      });

      const snapBefore = srv1.store.getLatestSnapshot(m.matchId)!;
      // Delete ALL snapshots and tamper with open_resolutions.preview_hash before restart.
      const db = (srv1.store as SqliteMatchStore).db;
      db.query("DELETE FROM snapshots WHERE match_id = ?").run(m.matchId);
      db.query("UPDATE open_resolutions SET preview_hash = 'tampered_hash' WHERE match_id = ?").run(m.matchId);
      srv1.close();

      // Restart lazily (NO rehydrateOpenMatches() call): GET /matches/:id rebuilds committed state from commands,
      // detects preview_hash drift, voids open_resolutions, logs NONDETERMINISM incident, and serves version 2 cleanly!
      const srv2 = createToyServer({ dbPath });
      try {
        const g = await reqJson<{ version: number; resolution: null; view: { provisional: boolean } }>(
          srv2.app,
          "GET",
          `/matches/${m.matchId}`,
          { token: m.tokens.alice },
        );
        expect(g.status).toBe(200);
        expect(g.body.version).toBe(snapBefore.version);
        expect(g.body.resolution).toBeNull();
        expect(g.body.view.provisional).toBe(false);
        expect(srv2.store.getOpenResolution(m.matchId)).toBeNull();
        expect(srv2.service.getIncidents(m.matchId).length).toBe(1);
        expect(srv2.service.getIncidents(m.matchId)[0]!.error.code).toBe("NONDETERMINISM");
      } finally {
        srv2.close();
      }
    });
  });

  test("app.onError maps all uncaught plugin KernelError/RuleViolation faults on GET /matches/:id and GET /matches/:id/stream to HTTP 500", async () => {
    type FaultMode = "none" | "throw" | "op" | "bad_output" | "free_text" | "reject";
    let faultMode: FaultMode = "none";
    const buggy: NativePluginBundle = {
      manifest: {
        id: "buggy",
        version: "0.1.0",
        engineApi: "^0.1",
        ops: [{ id: "touch", handler: "opTouch" }],
        actions: [{ id: "noop", handler: "actNoop", validate: "valNoop" }],
        legal: "legal",
      },
      handlers: {
        opTouch: () => null,
        valNoop: () => null,
        actNoop: () => null,
        legal: (ctx: Ctx, { seat }: { seat: string }) => {
          if (faultMode === "throw") throw new Error("boom in legal");
          if (faultMode === "op") ctx.op("touch", {});
          if (faultMode === "bad_output") return "not-an-array" as unknown as never[];
          if (faultMode === "free_text") return [{ type: "noop", seat, note: "free text prose!" }];
          if (faultMode === "reject") ctx.reject("BAD_LEGAL_REJECT");
          return [{ type: "noop", seat }];
        },
      },
    };
    const registry = new PluginRegistry({ plugins: [buggy] });
    const srv = createServer({ registry });
    try {
      const m = await setupJoinedMatch(srv.app, { plugins: ["buggy"] });

      const cases: Array<[FaultMode, string, string]> = [
        ["throw", "kernel", "HANDLER_ERROR"],
        ["op", "kernel", "OP_NOT_ALLOWED"],
        ["bad_output", "kernel", "INVALID_ARGUMENT"],
        ["free_text", "kernel", "DATA_BOUNDARY"],
        ["reject", "rule", "BAD_LEGAL_REJECT"],
      ];
      for (const [mode, expectedKind, expectedCode] of cases) {
        faultMode = mode;

        const getRes = await reqJson<{ error: { kind: string; code: string } }>(
          srv.app,
          "GET",
          `/matches/${m.matchId}`,
          { token: m.tokens.alice },
        );
        expect(getRes.status).toBe(500);
        expect(getRes.body.error).toMatchObject({ kind: expectedKind, code: expectedCode });

        const streamRes = await srv.app.fetch(
          new Request(`http://localhost/matches/${m.matchId}/stream`, {
            headers: { Authorization: `Bearer ${m.tokens.alice}` },
          }),
        );
        expect(streamRes.status).toBe(500);
        const streamBody = (await streamRes.json()) as { error: { kind: string; code: string } };
        expect(streamBody.error).toMatchObject({ kind: expectedKind, code: expectedCode });
      }
    } finally {
      srv.close();
    }
  });

  test("voided branch persists void + incident with fallback 500 body when post-void projection throws, and isolates per-seat fanOutResync", async () => {
    let failLegalForSeats = new Set<string>();
    const flaky: NativePluginBundle = {
      manifest: {
        id: "flaky",
        version: "0.1.0",
        engineApi: "^0.1",
        actions: [{ id: "step", handler: "actStep", validate: "valStep" }],
        legal: "legal",
      },
      handlers: {
        valStep: () => null,
        actStep: (ctx: Ctx, action: { seat: string }) => {
          const [choice] = ctx.choose({
            seat: action.seat,
            prompt: "flaky.pick",
            options: [{ id: "boom" }],
            min: 1,
            max: 1,
          });
          if (choice === "boom") {
            throw new Error("fault after answer");
          }
          return null;
        },
        legal: (_ctx: Ctx, { seat }: { seat: string }) => {
          if (failLegalForSeats.has(seat)) throw new Error(`legal broke for ${seat}`);
          return [{ type: "step", seat }];
        },
      },
    };
    const registry = new PluginRegistry({ plugins: [flaky] });
    const srv = createServer({ registry });
    try {
      const m = await setupJoinedMatch(srv.app, { plugins: ["flaky"] });

      // Subscribe Bob on SSE before the fault.
      const bobSse = await SseTestClient.connect(srv.app, `/matches/${m.matchId}/stream`, m.tokens.bob!);
      expect(bobSse.status).toBe(200);
      const initSnap = await bobSse.client!.nextEvent();
      expect(initSnap.event).toBe("snapshot");

      // Open a resolution so open_resolutions has a row in SQLite.
      const opened = await reqJson<{ resolution: { resolutionId: string; choiceIndex: number } }>(
        srv.app,
        "POST",
        `/matches/${m.matchId}/commands`,
        {
          token: m.tokens.alice,
          body: { commandId: "open-1", expectedVersion: 0, action: { type: "step" } },
        },
      );
      expect(opened.status).toBe(200);
      expect(srv.store.getOpenResolution(m.matchId)).not.toBeNull();
      const pendingNotice = await bobSse.client!.nextEvent();
      expect(pendingNotice.event).toBe("notice");

      // Now break legal projection ONLY for Alice (caller + seat 0 in fanOutResync),
      // while Bob's projection still works!
      failLegalForSeats = new Set(["alice"]);

      const faulted = await reqJson<{
        error: { code: string };
        resolutionVoided: boolean;
        incidentId: string;
        version: number;
        streamSeq: number;
        resolution: null;
        view?: unknown;
        legalActions?: unknown;
      }>(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: m.tokens.alice,
        body: {
          commandId: "ans-boom",
          resolutionId: opened.body.resolution.resolutionId,
          choiceIndex: 0,
          selected: ["boom"],
        },
      });

      // persistVoid() MUST have run: open_resolutions cleared, incident logged, fallback 500 body returned!
      expect(faulted.status).toBe(500);
      expect(faulted.body.resolutionVoided).toBe(true);
      expect(faulted.body.error.code).toBe("HANDLER_ERROR");
      expect(typeof faulted.body.incidentId).toBe("string");
      expect(faulted.body.version).toBe(0);
      expect(faulted.body.resolution).toBeNull();
      expect(faulted.body.view).toBeUndefined();
      expect(faulted.body.legalActions).toBeUndefined();
      expect(srv.store.getOpenResolution(m.matchId)).toBeNull();
      expect(srv.service.getIncidents(m.matchId).length).toBe(1);
      expect(srv.service.getIncidents(m.matchId)[0]!.id).toBe(faulted.body.incidentId);

      // fanOutResync() isolated Alice's throw so Bob STILL received his live SSE resync frame!
      const resync = await bobSse.client!.nextEvent();
      expect(resync.event).toBe("resync");
      expect((resync.data as { reason: string; version: number }).reason).toBe("resolution_voided");
      expect((resync.data as { version: number }).version).toBe(0);

      await bobSse.client!.close();
    } finally {
      srv.close();
    }
  });

  test("persistPending preserves cached resolutionCreatedAt across multi-choice steps without extra getOpenResolution reads", async () => {
    const timestamps = [
      "2026-12-12T00:00:00.000Z",
      "2026-12-12T00:00:01.000Z",
      "2026-12-12T00:00:02.000Z",
      "2026-12-12T00:00:10.000Z",
      "2026-12-12T00:00:20.000Z",
    ];
    let tick = 0;
    const clock = { now: () => timestamps[Math.min(tick++, timestamps.length - 1)]! };

    const baseStore = new SqliteMatchStore(":memory:");
    const recordedOpens: Array<{ createdAt: string; updatedAt: string }> = [];
    let openReadsDuringCommands = 0;
    let counting = false;
    const storeProxy = new Proxy(baseStore, {
      get(target, prop, receiver) {
        if (prop === "getOpenResolution") {
          return (matchId: string) => {
            if (counting) openReadsDuringCommands++;
            return target.getOpenResolution(matchId);
          };
        }
        if (prop === "persistPending") {
          return (step: Parameters<MatchStore["persistPending"]>[0]) => {
            recordedOpens.push({ createdAt: step.open.createdAt, updatedAt: step.open.updatedAt });
            return target.persistPending(step);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as MatchStore;

    const registry = new PluginRegistry({ plugins: [serverToyPlugin()] });
    const srv = createServer({ store: storeProxy, registry, clock });
    try {
      const m = await setupJoinedMatch(srv.app, { plugins: ["toy"] });
      counting = true;

      // Step 0: opens chain -> choice 0.
      const step0 = await reqJson<{ resolution: { resolutionId: string; choiceIndex: number } }>(
        srv.app,
        "POST",
        `/matches/${m.matchId}/commands`,
        { token: m.tokens.alice, body: { commandId: "c0", expectedVersion: 0, action: { type: "chain" } } },
      );
      expect(step0.status).toBe(200);

      // Step 1: answers choice 0 -> choice 1; openRow.createdAt MUST stay equal to step 0's createdAt.
      const step1 = await reqJson<{ resolution: { resolutionId: string; choiceIndex: number } }>(
        srv.app,
        "POST",
        `/matches/${m.matchId}/commands`,
        {
          token: m.tokens.alice,
          body: {
            commandId: "c1",
            resolutionId: step0.body.resolution.resolutionId,
            choiceIndex: 0,
            selected: ["opt_a"],
          },
        },
      );
      expect(step1.status).toBe(200);
      expect(recordedOpens).toHaveLength(2);
      expect(recordedOpens[0]!.createdAt).toBe(recordedOpens[0]!.updatedAt);
      expect(recordedOpens[1]!.createdAt).toBe(recordedOpens[0]!.createdAt);
      expect(recordedOpens[1]!.updatedAt).not.toBe(recordedOpens[1]!.createdAt);
      expect(openReadsDuringCommands).toBe(0);
    } finally {
      srv.close();
    }
  });
});
