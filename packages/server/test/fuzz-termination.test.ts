import { describe, expect, test } from "bun:test";
import {
  answer,
  hashData,
  KernelError,
  loadRuleset,
  matchLegal,
  nextInt,
  seedToState,
  startMatch,
  submit,
  validateAction,
  type Action,
  type ConfigLayer,
  type Json,
  type MatchRecord,
  type Ruleset,
  type Seat,
} from "@innovation/engine";
import {
  createServer,
  verifyReplayBundle,
  type ReplayBundle,
} from "../src/index.ts";
import { createSynthRegistry, reqJson, setupJoinedMatch, SseTestClient } from "./fixtures.ts";
import { syntheticGamePlugin } from "./synthetic-game-plugin.ts";

const ALL_SEATS = ["alice", "bob", "carol", "dave", "erin"] as const;
const MAX_STEPS = 3000;

interface FuzzCase {
  name: string;
  seats: readonly Seat[];
  seed: string;
  config?: Record<string, Json>;
}

const KERNEL_FUZZ_MATRIX: readonly FuzzCase[] = [
  // Official default config across 2–5 players (multiple seeds per seat count)
  { name: "2p-default-a", seats: ALL_SEATS.slice(0, 2), seed: "fuzz-2p-a" },
  { name: "2p-default-b", seats: ALL_SEATS.slice(0, 2), seed: "fuzz-2p-b" },
  { name: "2p-default-c", seats: ALL_SEATS.slice(0, 2), seed: "fuzz-2p-c" },
  { name: "3p-default-a", seats: ALL_SEATS.slice(0, 3), seed: "fuzz-3p-a" },
  { name: "3p-default-b", seats: ALL_SEATS.slice(0, 3), seed: "fuzz-3p-b" },
  { name: "3p-default-c", seats: ALL_SEATS.slice(0, 3), seed: "fuzz-3p-c" },
  { name: "4p-default-a", seats: ALL_SEATS.slice(0, 4), seed: "fuzz-4p-a" },
  { name: "4p-default-b", seats: ALL_SEATS.slice(0, 4), seed: "fuzz-4p-b" },
  { name: "5p-default-a", seats: ALL_SEATS.slice(0, 5), seed: "fuzz-5p-a" },
  { name: "5p-default-b", seats: ALL_SEATS.slice(0, 5), seed: "fuzz-5p-b" },
  // Varied setup & turn rules
  {
    name: "2p-random-first-always-one",
    seats: ALL_SEATS.slice(0, 2),
    seed: "fuzz-cfg-1",
    config: { setup: { firstPlayerRule: "random" }, turn: { firstTurnActionRule: "always_one" } },
  },
  {
    name: "3p-host-first-two-actions",
    seats: ALL_SEATS.slice(0, 3),
    seed: "fuzz-cfg-2",
    config: { setup: { firstPlayerRule: "host_first" }, turn: { firstTurnActionRule: "two_actions" } },
  },
  {
    name: "4p-random-first-two-actions",
    seats: ALL_SEATS.slice(0, 4),
    seed: "fuzz-cfg-3",
    config: { setup: { firstPlayerRule: "random" }, turn: { firstTurnActionRule: "two_actions" } },
  },
  // Scoring & pool options
  {
    name: "2p-no-pool-claim",
    seats: ALL_SEATS.slice(0, 2),
    seed: "fuzz-cfg-4",
    config: { scoring: { allowPoolClaim: false } },
  },
  {
    name: "3p-high-target",
    seats: ALL_SEATS.slice(0, 3),
    seed: "fuzz-cfg-5",
    config: { scoring: { targetScore: 14 } },
  },
  {
    name: "4p-low-target-no-pool",
    seats: ALL_SEATS.slice(0, 4),
    seed: "fuzz-cfg-6",
    config: { scoring: { targetScore: 5, allowPoolClaim: false } },
  },
  // Victory option matrix
  {
    name: "2p-deck-exhaustion-only",
    seats: ALL_SEATS.slice(0, 2),
    seed: "fuzz-cfg-7",
    config: { victory: { byScoreTarget: false, deckExhaustion: "highest_score" } },
  },
  {
    name: "3p-deck-most-cards",
    seats: ALL_SEATS.slice(0, 3),
    seed: "fuzz-cfg-8",
    config: { victory: { byScoreTarget: false, deckExhaustion: "most_cards" } },
  },
  {
    name: "2p-most-cards-low-target",
    seats: ALL_SEATS.slice(0, 2),
    seed: "fuzz-cfg-9",
    config: { scoring: { targetScore: 6 }, victory: { deckExhaustion: "most_cards" } },
  },
  {
    name: "3p-deck-exhaustion-high-hand",
    seats: ALL_SEATS.slice(0, 3),
    seed: "fuzz-cfg-10",
    config: { setup: { startingHandSize: 3 }, victory: { byScoreTarget: false, deckExhaustion: "highest_score" } },
  },
  {
    name: "5p-most-cards-no-pool",
    seats: ALL_SEATS.slice(0, 5),
    seed: "fuzz-cfg-11",
    config: { scoring: { allowPoolClaim: false }, victory: { deckExhaustion: "most_cards" } },
  },
  {
    name: "2p-starting-hand-3-actions-3",
    seats: ALL_SEATS.slice(0, 2),
    seed: "fuzz-cfg-12",
    config: { setup: { startingHandSize: 3 }, turn: { actionsPerTurn: 3 } },
  },
  {
    name: "4p-lower-score-target",
    seats: ALL_SEATS.slice(0, 4),
    seed: "fuzz-cfg-13",
    config: { scoring: { targetScore: 4 } },
  },
  {
    name: "5p-host-first-no-pool",
    seats: ALL_SEATS.slice(0, 5),
    seed: "fuzz-cfg-14",
    config: { setup: { firstPlayerRule: "host_first" }, scoring: { allowPoolClaim: false } },
  },
];

function buildIllegalProbes(match: MatchRecord, seats: readonly Seat[]): Action[] {
  const seatA = seats[0]!;
  const seatB = seats[1]!;
  const probes: Action[] = [
    { type: "unknown_action_xyz", seat: seatA },
    { type: "play", seat: seatA, card: "S999" },
    { type: "play", seat: seatB, card: "S999" },
    { type: "bank", seat: seatA, card: "S999" },
    { type: "initial_commit", seat: seatA, card: "S999" },
    { type: "draw", seat: "ghost_seat" },
  ];
  // Also mutate a non-active seat trying to draw during main turn phase.
  const turn = match.committed.store.turn as { phase?: string; active?: number } | undefined;
  if (turn && turn.phase === "playing" && typeof turn.active === "number") {
    const inactive = seats[(turn.active + 1) % seats.length]!;
    probes.push({ type: "draw", seat: inactive });
    probes.push({ type: "claim_pool", seat: inactive });
  }
  return probes;
}

describe("Phase 4 — Fuzz-to-termination, bidirectional validateAction parity, and malformed-input fuzzing (§A10)", () => {
  test("kernel fuzz matrix: 24 seeded 2–5p games across varied configs terminate cleanly, replay identically, and satisfy bidirectional validateAction parity", () => {
    const synth = syntheticGamePlugin();

    for (const tc of KERNEL_FUZZ_MATRIX) {
      const matchLayer: ConfigLayer | undefined = tc.config ? { config: { synth: tc.config } } : undefined;
      const rs: Ruleset = loadRuleset([synth], matchLayer ? { match: matchLayer } : {});
      let { match } = startMatch(rs, { matchId: `m-${tc.name}`, seats: [...tc.seats], seed: tc.seed });

      let rng = seedToState(`policy-${tc.seed}`);
      const pick = (n: number): number => {
        const step = nextInt(rng, n);
        rng = step.nextState;
        return step.value;
      };

      const log: Array<{ kind: "action"; action: Action } | { kind: "answer"; seat: Seat; selected: string[] }> = [];
      let steps = 0;

      while (!match.committed.status.finished && steps < MAX_STEPS) {
        steps++;
        if (match.open) {
          const ch = match.open.pending;
          const enabled = ch.options.filter((o) => o.enabled).map((o) => o.id);
          const count = ch.min + (ch.max > ch.min ? pick(ch.max - ch.min + 1) : 0);
          const pool = [...enabled];
          const selected: string[] = [];
          for (let i = 0; i < count && pool.length > 0; i++) {
            selected.push(pool.splice(pick(pool.length), 1)[0]!);
          }
          log.push({ kind: "answer", seat: ch.seat, selected });
          const res = answer(rs, match, ch.seat, selected);
          if (res.outcome.status !== "committed" && res.outcome.status !== "pending") {
            throw new Error(
              `[${tc.name}] step ${steps} answer faulted: ${res.outcome.status} ${JSON.stringify(res.outcome.error)}`,
            );
          }
          match = res.match;
        } else {
          const allLegal = tc.seats.flatMap((seat) => matchLegal(rs, match, seat) as Action[]);
          if (allLegal.length === 0) {
            throw new Error(`[${tc.name}] stuck state at step ${steps}: zero legal actions in unfinished game`);
          }

          // Bidirectional validateAction parity (sampled periodically across the whole game to keep runtime fast).
          if (steps <= 6 || steps % 25 === 0) {
            const preHash = hashData(match.committed);
            for (const legalAct of allLegal) {
              const v = validateAction(rs, match, legalAct);
              if (!v.ok) {
                throw new Error(
                  `[${tc.name}] step ${steps} legal action failed validateAction: ${JSON.stringify(legalAct)} -> ${JSON.stringify(v.error)}`,
                );
              }
            }
            for (const badAct of buildIllegalProbes(match, tc.seats)) {
              const v = validateAction(rs, match, badAct);
              if (!v.ok) {
                const sub = submit(rs, match, badAct);
                if (sub.outcome.status !== "rejected") {
                  throw new Error(
                    `[${tc.name}] step ${steps} illegal action validated false but submit returned ${sub.outcome.status}: ${JSON.stringify(badAct)}`,
                  );
                }
                expect(hashData(sub.match.committed)).toBe(preHash);
              }
            }
          }

          const chosen = allLegal[pick(allLegal.length)]!;
          log.push({ kind: "action", action: chosen });
          const res = submit(rs, match, chosen);
          if (res.outcome.status !== "committed" && res.outcome.status !== "pending") {
            throw new Error(
              `[${tc.name}] step ${steps} action faulted: ${res.outcome.status} ${JSON.stringify(res.outcome.error)} action=${JSON.stringify(chosen)}`,
            );
          }
          match = res.match;
        }
      }

      expect(match.committed.status.finished).toBe(true);
      expect(match.open).toBeNull();
      expect(match.committed.status.reason).not.toBeNull();
      for (const w of match.committed.status.winners) {
        expect(tc.seats).toContain(w);
      }

      // Deterministic full replay check.
      let { match: replay } = startMatch(rs, { matchId: `m-${tc.name}`, seats: [...tc.seats], seed: tc.seed });
      for (const cmd of log) {
        const res =
          cmd.kind === "action"
            ? submit(rs, replay, cmd.action)
            : answer(rs, replay, cmd.seat, cmd.selected);
        expect(["committed", "pending"]).toContain(res.outcome.status);
        replay = res.match;
      }
      expect(hashData(replay.committed)).toBe(hashData(match.committed));
    }
  });

  test("server HTTP + SSE + SQLite fuzz: 5 full 2–5p games reach finish and pass verifyReplayBundle", async () => {
    const cases: ReadonlyArray<{ name: string; seats: readonly Seat[]; config?: Record<string, Json> }> = [
      { name: "http-2p-default", seats: ALL_SEATS.slice(0, 2) },
      { name: "http-3p-default", seats: ALL_SEATS.slice(0, 3) },
      { name: "http-4p-host-first", seats: ALL_SEATS.slice(0, 4), config: { setup: { firstPlayerRule: "host_first" } } },
      {
        name: "http-5p-no-pool",
        seats: ALL_SEATS.slice(0, 5),
        config: { scoring: { allowPoolClaim: false }, victory: { deckExhaustion: "most_cards" } },
      },
      {
        name: "http-2p-deck-only",
        seats: ALL_SEATS.slice(0, 2),
        config: { victory: { byScoreTarget: false } },
      },
    ];

    const registry = createSynthRegistry();
    for (const [idx, tc] of cases.entries()) {
      const srv = createServer({ registry, sseKeepAliveMs: 0 });
      try {
        const m = await setupJoinedMatch(srv.app, {
          seats: [...tc.seats],
          plugins: ["synth"],
          ...(tc.config ? { config: { config: { synth: tc.config } } } : {}),
        });

        // Attach a live SSE listener on seat 0 to exercise live fan-out throughout the full match.
        const sseConn = await SseTestClient.connect(srv.app, `/matches/${m.matchId}/stream`, m.tokens[tc.seats[0]!]!);
        expect(sseConn.status).toBe(200);
        const initialSnap = await sseConn.client!.nextEvent();
        expect(initialSnap.event).toBe("snapshot");

        let rng = seedToState(`http-fuzz-${idx}-${tc.name}`);
        const pick = (n: number): number => {
          const st = nextInt(rng, n);
          rng = st.nextState;
          return st.value;
        };

        let cmdSeq = 0;
        let finished = false;
        let steps = 0;

        // Track current state from server responses (starting from initial GET per seat).
        const fetchSeat = async (seat: Seat) => {
          const r = await reqJson<{
            version: number;
            streamSeq: number;
            view: { status: { finished: boolean }; pending: { own: boolean; seat: Seat; min: number; max: number; options: Array<{ id: string; enabled: boolean }> } | null };
            legalActions: Action[];
            resolution: { resolutionId: string; choiceIndex: number } | null;
          }>(srv.app, "GET", `/matches/${m.matchId}`, { token: m.tokens[seat] });
          expect(r.status).toBe(200);
          return r.body;
        };

        // Complete simultaneous initial_meld phase first.
        for (const seat of tc.seats) {
          const snap = await fetchSeat(seat);
          const legal = snap.legalActions;
          expect(legal.length).toBeGreaterThan(0);
          const act = legal[pick(legal.length)]!;
          const { seat: _omit, ...actionBody } = act as Record<string, unknown>;
          const res = await reqJson<{ version: number }>(srv.app, "POST", `/matches/${m.matchId}/commands`, {
            token: m.tokens[seat],
            body: { commandId: `c-${++cmdSeq}`, expectedVersion: snap.version, action: actionBody },
          });
          expect(res.status).toBe(200);
        }

        // Main game loop: query active/chooser seat directly (using turn.active or pending.seat) to keep HTTP roundtrips lean.
        let currentSnap = await fetchSeat(tc.seats[0]!);
        while (!finished && steps < MAX_STEPS) {
          steps++;
          if (currentSnap.view.status.finished) {
            finished = true;
            break;
          }
          if (currentSnap.resolution !== null) {
            const chooser = currentSnap.view.pending!.seat;
            const chooserSnap = currentSnap.view.pending!.own ? currentSnap : await fetchSeat(chooser);
            const p = chooserSnap.view.pending!;
            expect(p.own).toBe(true);
            const enabled = p.options.filter((o) => o.enabled).map((o) => o.id);
            const count = p.min + (p.max > p.min ? pick(p.max - p.min + 1) : 0);
            const pool = [...enabled];
            const selected: string[] = [];
            for (let k = 0; k < count && pool.length > 0; k++) {
              selected.push(pool.splice(pick(pool.length), 1)[0]!);
            }
            const res = await reqJson<typeof currentSnap>(srv.app, "POST", `/matches/${m.matchId}/commands`, {
              token: m.tokens[chooser],
              body: {
                commandId: `c-${++cmdSeq}`,
                resolutionId: currentSnap.resolution.resolutionId,
                choiceIndex: currentSnap.resolution.choiceIndex,
                selected,
              },
            });
            expect(res.status).toBe(200);
            currentSnap = res.body;
            if (currentSnap.view.status.finished) finished = true;
          } else {
            // Find the seat with legal actions (in turn phase, active seat from store.turn.active).
            const turn = (currentSnap.view as unknown as { store: { turn: { active: number } } }).store.turn;
            const activeSeat = tc.seats[turn.active]!;
            const activeSnap =
              currentSnap.legalActions.length > 0 && currentSnap.legalActions[0]!.seat === activeSeat
                ? currentSnap
                : await fetchSeat(activeSeat);
            expect(activeSnap.legalActions.length).toBeGreaterThan(0);
            const act = activeSnap.legalActions[pick(activeSnap.legalActions.length)]!;
            const { seat: _omit, ...actionBody } = act as Record<string, unknown>;
            const res = await reqJson<typeof currentSnap>(srv.app, "POST", `/matches/${m.matchId}/commands`, {
              token: m.tokens[activeSeat],
              body: {
                commandId: `c-${++cmdSeq}`,
                expectedVersion: activeSnap.version,
                action: actionBody,
              },
            });
            expect(res.status).toBe(200);
            currentSnap = res.body;
            if (currentSnap.view.status.finished) finished = true;
          }
        }

        expect(finished).toBe(true);

        // Fetch verified replay bundle from GET /matches/:id/replay and independently re-verify it!
        const repRes = await reqJson<ReplayBundle>(srv.app, "GET", `/matches/${m.matchId}/replay`, {
          token: m.tokens[tc.seats[0]!],
        });
        expect(repRes.status).toBe(200);
        const replayed = verifyReplayBundle(registry, repRes.body);
        expect(replayed.status.finished).toBe(true);
        expect(replayed.version).toBe(currentSnap.version);

        await sseConn.client!.close();
      } finally {
        srv.close();
      }
    }
  });

  test("malformed-input fuzzing on kernel (submit, answer, validateAction, loadRuleset) never crashes or corrupts state", () => {
    const rs = loadRuleset([syntheticGamePlugin()]);
    const { match } = startMatch(rs, { matchId: "malformed-k", seats: ["alice", "bob"], seed: "mal-seed" });
    const preHash = hashData(match.committed);

    const weirdPayloads: unknown[] = [
      null,
      undefined,
      0,
      "",
      [],
      {},
      { type: 123, seat: "alice" },
      { type: "", seat: "alice" },
      { type: "draw", seat: null },
      { type: "draw", seat: "constructor" },
      { type: "draw", seat: "__proto__" },
      { type: "toString", seat: "alice" },
      { type: "play", seat: "alice", card: { nested: true } },
      { type: "play", seat: "alice", card: ["S01"] },
      { type: "bank", seat: "alice", card: NaN },
      { type: "bank", seat: "alice", card: Infinity },
      { type: "bank", seat: "alice", card: -1 },
      { type: "play", seat: "alice", card: "S01", fn: () => {} },
      JSON.parse('{"__proto__":{"polluted":true},"type":"draw","seat":"alice"}'),
    ];

    for (const bad of weirdPayloads) {
      const v = validateAction(rs, match, bad as Action);
      expect(v.ok).toBe(false);
      const s = submit(rs, match, bad as Action);
      expect(s.outcome.status).toBe("rejected");
      expect(hashData(s.match.committed)).toBe(preHash);
    }

    // Malformed answer() when no resolution is open and when one is open.
    const ansNoOpen = answer(rs, match, "alice", ["anything"]);
    expect(ansNoOpen.outcome.status).toBe("rejected");
    expect(hashData(ansNoOpen.match.committed)).toBe(preHash);

    // Malformed loadRuleset inputs throw KernelError (never raw TypeError).
    const badBundles: unknown[] = [
      [null],
      [{}],
      [{ manifest: null, handlers: {} }],
      [{ manifest: { id: "bad.dot", version: "1", engineApi: "^0.1" }, handlers: {} }],
      [{ manifest: { id: "x", version: "1", engineApi: "^9.9" }, handlers: {} }],
      [{ manifest: { id: "x", version: "1", engineApi: "^0.1", zones: "not-array" }, handlers: {} }],
      [{ manifest: { id: "x", version: "1", engineApi: "^0.1" }, handlers: {}, cards: "not-array" }],
    ];
    for (const bundles of badBundles) {
      let threwKernelError = false;
      try {
        loadRuleset(bundles as never);
      } catch (err) {
        expect(err).toBeInstanceOf(KernelError);
        threwKernelError = true;
      }
      expect(threwKernelError).toBe(true);
    }

    // Verify no prototype pollution happened.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test("malformed-input fuzzing on server HTTP endpoints returns clean 4xx without uncaught 500s or state corruption", async () => {
    const srv = createServer({ registry: createSynthRegistry(), maxBodyBytes: 4096, sseKeepAliveMs: 0 });
    try {
      const m = await setupJoinedMatch(srv.app, { seats: ["alice", "bob"], plugins: ["synth"] });
      const before = await reqJson<{ version: number; view: unknown }>(srv.app, "GET", `/matches/${m.matchId}`, {
        token: m.tokens.alice,
      });
      expect(before.status).toBe(200);

      // 1. Raw invalid JSON across POST endpoints -> 400.
      for (const path of [
        "/matches",
        `/matches/${m.matchId}/join`,
        `/matches/${m.matchId}/validate`,
        `/matches/${m.matchId}/commands`,
        `/matches/${m.matchId}/push-subscriptions`,
      ]) {
        const res = await srv.app.fetch(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${m.tokens.alice}`,
              "Content-Type": "application/json",
            },
            body: "{not valid json",
          }),
        );
        expect(res.status).toBe(400);
      }

      // 2. Oversized payload (> maxBodyBytes) -> 413.
      const tooBig = await srv.app.fetch(
        new Request(`http://localhost/matches/${m.matchId}/commands`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${m.tokens.alice}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ commandId: "big", expectedVersion: 0, action: { type: "x", pad: "a".repeat(5000) } }),
        }),
      );
      expect(tooBig.status).toBe(413);

      // 3. Fuzz POST /matches with malformed bodies -> 400 (never 500).
      const badCreateBodies: unknown[] = [
        null,
        [],
        {},
        { seats: [] },
        { seats: ["alice", "alice"] },
        { seats: [123, "bob"] },
        { seats: ["alice", "bob"], seed: "client-seed-forbidden" },
        { seats: ["alice", "bob"], plugins: ["nonexistent"] },
        { seats: ["alice", "bob"], extraField: true },
        { seats: ["alice", "bob"], config: { config: { synth: { unknownKey: 1 } } } },
        JSON.parse('{"seats":["alice","bob"],"__proto__":{"polluted":true}}'),
      ];
      for (const body of badCreateBodies) {
        const r = await reqJson(srv.app, "POST", "/matches", { body });
        expect(r.status).toBeGreaterThanOrEqual(400);
        expect(r.status).toBeLessThan(500);
      }

      // 4. Fuzz POST /matches/:id/commands and /validate with malformed payloads -> 4xx (never 500).
      const badCommandBodies: unknown[] = [
        null,
        [],
        {},
        { commandId: "" },
        { commandId: "x", expectedVersion: -1, action: { type: "draw" } },
        { commandId: "x2", expectedVersion: "0", action: { type: "draw" } },
        { commandId: "x3", expectedVersion: 0, action: null },
        { commandId: "x4", expectedVersion: 0, action: { type: "draw", seat: "bob" } }, // seat spoofing -> 403
        { commandId: "x5", resolutionId: "res_missing", choiceIndex: 0, selected: ["a"] },
        { commandId: "x6", resolutionId: "res_missing", choiceIndex: -1, selected: "not-array" },
        { commandId: "x7", expectedVersion: 0, action: { type: "draw" }, extra: 1 },
        JSON.parse('{"commandId":"x8","expectedVersion":0,"action":{"type":"draw"},"__proto__":{"polluted":true}}'),
      ];
      for (const body of badCommandBodies) {
        const r = await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
          token: m.tokens.alice,
          body,
        });
        expect(r.status).toBeGreaterThanOrEqual(400);
        expect(r.status).toBeLessThan(500);
      }

      const badValidateBodies: unknown[] = [
        null,
        {},
        { action: null },
        { action: { type: "" } },
        { action: { type: "draw", seat: "bob" } },
        { action: { type: "draw" }, extra: true },
      ];
      for (const body of badValidateBodies) {
        const r = await reqJson(srv.app, "POST", `/matches/${m.matchId}/validate`, {
          token: m.tokens.alice,
          body,
        });
        expect(r.status).toBeGreaterThanOrEqual(400);
        expect(r.status).toBeLessThan(500);
      }

      // 5. Malformed Authorization headers -> 401/403 (never 500).
      for (const auth of ["", "Basic abc", "Bearer", "Bearer ", "Bearer invalid_token_123"]) {
        const res = await srv.app.fetch(
          new Request(`http://localhost/matches/${m.matchId}`, {
            method: "GET",
            headers: auth ? { Authorization: auth } : {},
          }),
        );
        expect([401, 403]).toContain(res.status);
      }

      // 6. Malformed push subscriptions -> 400 (never 500).
      for (const body of [
        {},
        { endpoint: "http://insecure.example/push", keys: { p256dh: "a", auth: "b" } },
        { endpoint: "javascript:alert(1)", keys: { p256dh: "a", auth: "b" } },
        { endpoint: "https://push.example/ok", keys: "not-object" },
      ]) {
        const r = await reqJson(srv.app, "POST", `/matches/${m.matchId}/push-subscriptions`, {
          token: m.tokens.alice,
          body,
        });
        expect(r.status).toBe(400);
      }

      // Match state must be completely untouched and no prototype pollution occurred.
      const after = await reqJson<{ version: number; view: unknown }>(srv.app, "GET", `/matches/${m.matchId}`, {
        token: m.tokens.alice,
      });
      expect(after.status).toBe(200);
      expect(after.body).toEqual(before.body);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    } finally {
      srv.close();
    }
  });
});
