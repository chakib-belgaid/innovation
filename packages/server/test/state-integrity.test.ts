import { expect, test } from "bun:test";
import { hashData, type KernelState } from "@innovation/engine";
import { MatchService, SqliteMatchStore, verifyReplayBundle, type ReplayBundle } from "../src/index.ts";
import { createToyServer, setupJoinedMatch } from "./fixtures.ts";

async function finishedGame() {
  const server = createToyServer();
  try {
    const { matchId } = await setupJoinedMatch(server.app, { plugins: ["toy"] });
    const initial = server.store.getLatestSnapshot(matchId)!;
    for (const [i, seat, type] of [[0, "alice", "public_step"], [1, "bob", "win"]] as const) {
      const step = await server.service.executeCommand(matchId, seat, {
        commandId: "c" + i, expectedVersion: i, action: { type },
      });
      expect(step.statusCode).toBe(200);
    }
    const bundle = await server.service.getReplay(matchId, "bob");
    const registry = server.service.registry;
    const store = server.store as SqliteMatchStore;
    // A cold service exercises persistence without touching the old cache.
    const reload = () => new MatchService({ store, registry }).getMatchState(matchId, "alice");
    return { bundle, registry, store, initial, reload, close: server.close };
  } catch (error) {
    server.close();
    throw error;
  }
}

const changes: Record<string, (bundle: ReplayBundle) => void> = {
  version: (b) => { b.version++; },
  finished: (b) => { b.status.finished = false; },
  winner: (b) => { b.status.winners = ["alice"]; },
  reason: (b) => { b.status.reason = "other"; },
  seat: (b) => { b.commands[1]!.seat = "alice"; },
};

for (const [field, mutate] of Object.entries(changes)) {
  test(`replay rejects inconsistent ${field} even when the state hashes match`, async () => {
    const game = await finishedGame();
    try {
      const copy = structuredClone(game.bundle);
      mutate(copy);
      expect(() => verifyReplayBundle(game.registry, copy)).toThrow("REPLAY_DRIFT");
    } finally {
      game.close();
    }
  });
}

test("cold load rejects a stale snapshot and a self-consistent snapshot that differs from the log", async () => {
  const game = await finishedGame();
  try {
    const { store, bundle, reload, initial } = game;
    const latest = store.getLatestSnapshot(bundle.matchId)!;
    expect((await reload()).version).toBe(2);
    const write = (state: KernelState) => store.db.query(
      "UPDATE snapshots SET state_json = ?, state_hash = ? WHERE match_id = ?",
    ).run(JSON.stringify(state), hashData(state), bundle.matchId);
    write(initial.state);
    await expect(reload()).rejects.toMatchObject({ code: "STATE_CORRUPTED" });
    write({ ...latest.state, eventSeq: latest.state.eventSeq + 1 });
    await expect(reload()).rejects.toMatchObject({ code: "STATE_CORRUPTED" });
    store.db.query("DELETE FROM snapshots WHERE match_id = ?").run(bundle.matchId);
    expect(await reload()).toMatchObject({ version: 2, view: { status: bundle.status } });
    store.db.query("UPDATE commands SET seat = 'alice' WHERE match_id = ? AND seq = 2").run(bundle.matchId);
    await expect(reload()).rejects.toMatchObject({ code: "REPLAY_DRIFT" });
  } finally {
    game.close();
  }
});

test("cold load checks the initial snapshot identity even before any command exists", async () => {
  const server = createToyServer();
  try {
    const { matchId } = await setupJoinedMatch(server.app, { plugins: ["toy"] });
    const store = server.store as SqliteMatchStore;
    const state = store.getLatestSnapshot(matchId)!.state;
    const service = new MatchService({ store, registry: server.service.registry });
    for (const copy of [{ ...state, matchId: "other" }, { ...state, version: 1 },
      { ...state, status: { ...state.status, finished: true } }]) {
      store.db.query("UPDATE snapshots SET state_json = ?, state_hash = ? WHERE match_id = ?")
        .run(JSON.stringify(copy), hashData(copy), matchId);
      await expect(service.getMatchState(matchId, "alice")).rejects.toMatchObject({ code: "STATE_CORRUPTED" });
    }
    expect(service.cachedMatchCount).toBe(0);
  } finally {
    server.close();
  }
});
