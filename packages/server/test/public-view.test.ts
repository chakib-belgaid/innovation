import { describe, expect, test } from "bun:test";
import { createToyServer, reqJson, setupJoinedMatch } from "./fixtures.ts";

type Snapshot = {
  version: number;
  streamSeq: number;
  legalActions: unknown[];
  resolution: unknown;
  view: {
    viewer: string | null;
    piles: { zone: string; seat?: string; count?: number; cards?: string[] }[];
    store: Record<string, unknown>;
  };
};

describe("public (spectator) view", () => {
  test("any seat can read the public view, which hides every private card and store value", async () => {
    const srv = createToyServer();
    try {
      const m = await setupJoinedMatch(srv.app, { plugins: ["toy"] });
      const alice = m.tokens.alice!;
      const step = await reqJson(srv.app, "POST", `/matches/${m.matchId}/commands`, {
        token: alice,
        body: { commandId: "c1", expectedVersion: 0, action: { type: "secret_step" } },
      });
      expect(step.status).toBe(200);

      const own = await reqJson<Snapshot>(srv.app, "GET", `/matches/${m.matchId}`, { token: alice });
      const ownHand = own.body.view.piles.find((p) => p.zone === "hand" && p.seat === "alice");
      expect(ownHand?.cards?.length).toBeGreaterThan(0);

      for (const token of [alice, m.tokens.bob!]) {
        const pub = await reqJson<Snapshot>(srv.app, "GET", `/matches/${m.matchId}/public`, { token });
        expect(pub.status).toBe(200);
        expect(pub.body.view.viewer).toBeNull();
        expect(pub.body.legalActions).toEqual([]);
        expect(pub.body.resolution).toBeNull();
        expect(pub.body.streamSeq).toBe(pub.body.version);
        // Owner-only piles show neither cards nor counts; owner-only store values are absent.
        for (const pile of pub.body.view.piles.filter((p) => p.zone === "hand")) {
          expect(pile.cards).toBeUndefined();
          expect(pile.count).toBeUndefined();
        }
        expect(JSON.stringify(pub.body.view.store)).not.toContain("secretNote");
        expect(pub.body.view.store).toEqual(
          Object.fromEntries(Object.entries(own.body.view.store).filter(([key]) => key !== "secretNote")),
        );
      }
    } finally {
      srv.close();
    }
  });

  test("the public view needs a token of this match", async () => {
    const srv = createToyServer();
    try {
      const m1 = await setupJoinedMatch(srv.app, { plugins: ["toy"] });
      const m2 = await setupJoinedMatch(srv.app, { plugins: ["toy"] });
      expect((await reqJson(srv.app, "GET", `/matches/${m1.matchId}/public`)).status).toBe(401);
      expect(
        (await reqJson(srv.app, "GET", `/matches/${m2.matchId}/public`, { token: m1.tokens.alice! })).status,
      ).toBe(403);
    } finally {
      srv.close();
    }
  });
});
