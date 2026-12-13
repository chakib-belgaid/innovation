import { expect, test } from "bun:test";
import { createServer, InMemoryEventBus, PluginRegistry } from "../src/index.ts";
import { RecordingNotifier, reqJson, serverToyPlugin, setupJoinedMatch } from "./fixtures.ts";

function trackedServer(failSeat?: string) {
  const toy = serverToyPlugin();
  const calls: string[] = [];
  const legal = toy.handlers!.legal!;
  toy.handlers!.legal = (ctx, input) => {
    const { seat } = input as { seat: string };
    calls.push(seat);
    if (seat === failSeat) throw new Error("notification lookup failed");
    return legal(ctx, input);
  };
  const notifier = new RecordingNotifier();
  const registry = new PluginRegistry({ plugins: [toy] });
  return { ...createServer({ registry, notifier }), calls, notifier };
}

test("connected opponents skip legal enumeration, including the next player", async () => {
  const srv = trackedServer();
  try {
    const seats = ["alice", "bob", "carol", "dan", "eve"];
    const { matchId, tokens } = await setupJoinedMatch(srv.app, { seats, plugins: ["toy"] });
    const unsubscribe = seats.map((s) => srv.service.eventBus.subscribe(matchId, s, () => {}));
    srv.calls.length = 0;
    const result = await reqJson(srv.app, "POST", `/matches/${matchId}/commands`, {
      token: tokens.alice, body: { commandId: "move", expectedVersion: 0, action: { type: "public_step" } },
    });
    expect(result.status).toBe(200);
    expect(srv.calls).toEqual(["alice"]); // response only
    expect(srv.notifier.events).toEqual([]);
    for (const stop of unsubscribe) stop();
    await srv.service.executeCommand(matchId, "bob", {
      commandId: "next", expectedVersion: 1, action: { type: "public_step" },
    });
    expect(srv.notifier.events).toMatchObject([{ seat: "carol", type: "your_turn" }]);
  } finally {
    srv.close();
  }
});

test("the default server skips notification-only lookups without a notifier", async () => {
  const registry = new PluginRegistry({ plugins: [serverToyPlugin()] });
  let probes = 0;
  const eventBus = new InMemoryEventBus();
  eventBus.hasSubscribers = () => { probes++; return false; };
  const srv = createServer({ registry, eventBus });
  try {
    const { matchId } = await setupJoinedMatch(srv.app, { plugins: ["toy"] });
    const result = await srv.service.executeCommand(matchId, "alice", {
      commandId: "move", expectedVersion: 0, action: { type: "public_step" },
    });
    expect(result.statusCode).toBe(200);
    expect(probes).toBe(0);
  } finally {
    srv.close();
  }
});

test("a failed offline legal lookup preserves the committed response, retry and later seat checks", async () => {
  const srv = trackedServer("alice");
  try {
    const { matchId, tokens } = await setupJoinedMatch(srv.app, {
      seats: ["bob", "alice", "carol"], plugins: ["toy"],
    });
    const path = `/matches/${matchId}/commands`;
    const request = {
      token: tokens.bob, body: { commandId: "move", expectedVersion: 0, action: { type: "public_step" } },
    };
    const result = await reqJson(srv.app, "POST", path, request);
    const retry = await reqJson(srv.app, "POST", path, request);
    expect(srv.store.getCommands(matchId)).toHaveLength(1);
    expect(result.status).toBe(200);
    expect(result.body.version).toBe(1);
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ ...result.body, replayed: true });
    expect(srv.calls).toContain("carol");
    expect(srv.notifier.events).toEqual([]);
  } finally {
    srv.close();
  }
});

test("a broken event bus cannot fail persisted commands or suppress other offline seats", async () => {
  class FailingBus extends InMemoryEventBus {
    override publish(): void { throw new Error("publish failed"); }
    override hasSubscribers(matchId: string, seat: string): boolean {
      if (seat === "alice") throw new Error("subscriber check failed");
      return super.hasSubscribers(matchId, seat);
    }
  }
  const notifier = new RecordingNotifier();
  const registry = new PluginRegistry({ plugins: [serverToyPlugin()] });
  const srv = createServer({ registry, notifier, eventBus: new FailingBus() });
  try {
    const pending = await setupJoinedMatch(srv.app, { plugins: ["toy"] });
    const choice = await reqJson(srv.app, "POST", `/matches/${pending.matchId}/commands`, {
      token: pending.tokens.alice, body: { commandId: "ask", expectedVersion: 0, action: { type: "chain" } },
    });
    expect(choice.status).toBe(200);
    expect(choice.body.resolution).toMatchObject({ choiceIndex: 0 });
    expect(srv.store.getOpenResolution(pending.matchId)).not.toBeNull();

    const { matchId, tokens } = await setupJoinedMatch(srv.app, { plugins: ["toy"] });
    const result = await reqJson(srv.app, "POST", `/matches/${matchId}/commands`, {
      token: tokens.alice, body: { commandId: "win", expectedVersion: 0, action: { type: "win" } },
    });
    expect(result.status).toBe(200);
    expect(result.body.version).toBe(1);
    expect(notifier.events).toMatchObject([{ seat: "bob", type: "game_finished" }]);
  } finally {
    srv.close();
  }
});
