import { describe, expect, test } from "bun:test";
import { createToyServer, reqJson, setupJoinedMatch } from "./fixtures.ts";

type Frames = {
  matchId: string;
  viewer: string;
  status: { finished: boolean; winners: string[] };
  frames: {
    seq: number;
    seat: string | null;
    action: { type: string } | null;
    view: {
      version: number;
      viewer: string | null;
      status: { finished: boolean };
      piles: { zone: string; seat?: string; count?: number; cards?: string[] }[];
      store: Record<string, unknown>;
    };
  }[];
};

const hand = (frame: Frames["frames"][number], seat: string) =>
  frame.view.piles.find((p) => p.zone === "hand" && p.seat === seat);

describe("replay frames", () => {
  test("a player watches a finished match back from their own seat, one frame per command", async () => {
    const srv = createToyServer();
    try {
      const m = await setupJoinedMatch(srv.app, { plugins: ["toy"] });
      const { alice, bob } = m.tokens as { alice: string; bob: string };
      const play = async (token: string, commandId: string, expectedVersion: number, type: string) =>
        expect(
          (
            await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
              token,
              body: { commandId, expectedVersion, action: { type } },
            })
          ).status,
        ).toBe(200);

      await play(alice, "c1", 0, "secret_step");
      // Mid-game there is nothing to watch back yet.
      const early = await reqJson(srv.app, "GET", `/matches/${m.matchId}/replay/frames`, { token: alice });
      expect(early.status).toBe(409);
      expect((early.body.error as { code: string }).code).toBe("MATCH_NOT_FINISHED");

      await play(alice, "c2", 1, "public_step");
      await play(bob, "c3", 2, "win");

      const own = await reqJson<Frames>(srv.app, "GET", `/matches/${m.matchId}/replay/frames`, { token: alice });
      expect(own.status).toBe(200);
      expect(own.body.viewer).toBe("alice");
      expect(own.body.status).toMatchObject({ finished: true, winners: ["bob"] });
      expect(own.body.frames.map((f) => [f.seq, f.seat, f.action?.type ?? null])).toEqual([
        [0, null, null],
        [1, "alice", "secret_step"],
        [2, "alice", "public_step"],
        [3, "bob", "win"],
      ]);
      expect(own.body.frames.map((f) => f.view.version)).toEqual([0, 1, 2, 3]);
      expect(own.body.frames.every((f) => f.view.viewer === "alice")).toBe(true);
      expect(own.body.frames.at(-1)?.view.status.finished).toBe(true);

      // The last frame is the position the players ended on.
      const final = await reqJson<{ view: Frames["frames"][number]["view"] }>(
        srv.app,
        "GET",
        `/matches/${m.matchId}`,
        { token: alice },
      );
      expect(own.body.frames.at(-1)?.view.piles).toEqual(final.body.view.piles);
      expect(own.body.frames.at(-1)?.view.store).toEqual(final.body.view.store);

      // Alice sees the card she drew in secret; Bob's frames show neither the card nor her note.
      expect(hand(own.body.frames[1]!, "alice")?.cards?.length).toBeGreaterThan(0);
      expect(own.body.frames[1]!.view.store.secretNote).toEqual({ alice: 1 });
      const theirs = await reqJson<Frames>(srv.app, "GET", `/matches/${m.matchId}/replay/frames`, { token: bob });
      expect(theirs.status).toBe(200);
      expect(theirs.body.viewer).toBe("bob");
      for (const frame of theirs.body.frames) {
        expect(hand(frame, "alice")?.cards).toBeUndefined();
        expect(frame.view.store.secretNote).not.toHaveProperty("alice");
      }
    } finally {
      srv.close();
    }
  });

  test("replay frames need a token of this match", async () => {
    const srv = createToyServer();
    try {
      const m1 = await setupJoinedMatch(srv.app, { plugins: ["toy"] });
      const m2 = await setupJoinedMatch(srv.app, { plugins: ["toy"] });
      expect((await reqJson(srv.app, "GET", `/matches/${m1.matchId}/replay/frames`)).status).toBe(401);
      expect(
        (await reqJson(srv.app, "GET", `/matches/${m1.matchId}/replay/frames`, { token: m2.tokens.alice! })).status,
      ).toBe(403);
    } finally {
      srv.close();
    }
  });
});
