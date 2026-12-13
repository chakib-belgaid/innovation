import { expect, test } from "bun:test";
import {
  loadRuleset, matchLegal, resolve, startMatch, submit, validateAction,
  type Action, type Ctx, type NativePluginBundle,
} from "../src/index.ts";

function fixture(withFilter = true) {
  const counts = { legal: 0, filter: 0, act: 0 };
  const action = { type: "play", seat: "alice", card: "A" };
  const plugin: NativePluginBundle = {
    manifest: {
      id: "cards", version: "0.1.0", engineApi: "^0.1",
      actions: [{ id: "play", handler: "act" }],
      legal: "legal",
      hooks: withFilter ? [{ id: "cards.filter", point: "legalFilter", handler: "filter" }] : [],
    },
    handlers: {
      legal: () => { counts.legal++; return [action]; },
      filter: (_ctx: Ctx, { actions }: { actions: Action[] }) => {
        counts.filter++;
        return { actions: [...actions, { ...action, card: "B" }] };
      },
      act: () => { counts.act++; return null; },
    },
  };
  const rules = loadRuleset([plugin]);
  const { match } = startMatch(rules, { matchId: "test", seats: ["alice", "bob"], seed: 42 });
  return { counts, rules, match, action };
}

for (const withFilter of [true, false]) {
  test(`unvalidated enumerated actions require exact membership (filter=${withFilter})`, () => {
    const { rules, match, counts, action } = fixture(withFilter);
    for (const input of [{ type: action.type, seat: action.seat }, { ...action, extra: true }]) {
      expect(validateAction(rules, match, input).ok).toBe(false);
      expect(submit(rules, match, input).outcome.status).toBe("rejected");
    }
    expect(counts.act).toBe(0);
    expect(submit(rules, match, action).outcome.status).toBe("committed");
  });
}

test("a filter-appended action is validated with one enumeration and one filter pass", () => {
  const { rules, match, counts, action } = fixture();
  const appended = { ...action, card: "B" };
  expect(validateAction(rules, match, appended)).toEqual({ ok: true });
  expect(counts).toEqual({ legal: 1, filter: 1, act: 0 });
  expect(submit(rules, match, appended).outcome.status).toBe("committed");
});

test("legal enumeration, filtering and execution share one call budget", () => {
  const { rules, match, counts, action } = fixture();
  expect(resolve(rules, match.committed, action, [], { budgets: { calls: 2 } })).toMatchObject({
    kind: "fault", error: { code: "BUDGET_EXCEEDED", params: { budget: "calls" } },
  });
  expect(counts.act).toBe(0);
  expect(resolve(rules, match.committed, action, [], { budgets: { calls: 3 } })).toMatchObject({
    kind: "done", stats: { calls: 3 },
  });
});

test("short requests cannot hide which variant a filter removed", () => {
  const rules = loadRuleset([{
    manifest: {
      id: "variants", version: "0.1.0", engineApi: "^0.1",
      actions: [{ id: "play", handler: "act", validate: "validate" }],
      legal: "legal",
      hooks: [{ id: "variants.keep", point: "legalFilter", handler: "keep" }],
    },
    handlers: {
      legal: () => ["A", "B"].map((card) => ({ type: "play", seat: "alice", card })),
      keep: (_ctx: Ctx, { actions }: { actions: Action[] }) => ({ actions: actions.slice(1) }),
      validate: () => null,
      act: () => null,
    },
  }]);
  const { match } = startMatch(rules, { matchId: "test", seats: ["alice", "bob"], seed: 42 });
  const short = { type: "play", seat: "alice" };
  expect(validateAction(rules, match, short).ok).toBe(false);
  expect(submit(rules, match, short).outcome.status).toBe("rejected");
});

test("a later filter can remove an action introduced by an earlier filter", () => {
  const kept = { type: "play", seat: "alice", card: "A" };
  const removed = { ...kept, card: "B" };
  const rules = loadRuleset([{
    manifest: {
      id: "chain", version: "0.1.0", engineApi: "^0.1",
      actions: [{ id: "play", handler: "act", validate: "validate" }],
      legal: "legal",
      hooks: [
        { id: "chain.add", point: "legalFilter", handler: "add" },
        { id: "chain.remove", point: "legalFilter", handler: "remove" },
      ],
    },
    handlers: {
      legal: () => [kept],
      add: (_ctx: Ctx, { actions }: { actions: Action[] }) => ({ actions: [...actions, removed] }),
      remove: (_ctx: Ctx, { actions }: { actions: Action[] }) => ({
        actions: actions.filter((a) => a.card !== "B"),
      }),
      validate: () => null,
      act: () => null,
    },
  }], { match: { conflicts: { order: { legalFilter: ["chain.add", "chain.remove"] } } } });
  const { match } = startMatch(rules, { matchId: "test", seats: ["alice", "bob"], seed: 42 });
  expect(matchLegal(rules, match, "alice")).toEqual([kept]);
  for (const input of [removed, { ...removed, extra: true }, { type: "play", seat: "alice" }]) {
    expect(validateAction(rules, match, input)).toMatchObject({
      ok: false, error: { params: { reason: "gated_by_legal_filter" } },
    });
    expect(submit(rules, match, input).outcome.status).toBe("rejected");
  }
  expect(submit(rules, match, kept).outcome.status).toBe("committed");
});

test("restoring an offer permits its short form without restoring its siblings", () => {
  const short = { type: "play", seat: "alice", card: "A" };
  const restored = { ...short, cost: 1 };
  const removed = { ...restored, card: "B" };
  const rules = loadRuleset([{
    manifest: {
      id: "restore", version: "0.1.0", engineApi: "^0.1",
      actions: [{ id: "play", handler: "act", validate: "validate" }],
      legal: "legal",
      hooks: [
        { id: "restore.hide", point: "legalFilter", handler: "hide" },
        { id: "restore.show", point: "legalFilter", handler: "show" },
      ],
    },
    handlers: {
      legal: () => [restored, removed],
      hide: () => ({ actions: [] }),
      // Reconstruct the same offer in a different property order.
      show: () => ({ actions: [{ cost: 1, ...short }] }),
      validate: () => null,
      act: () => null,
    },
  }], { match: { conflicts: { order: { legalFilter: ["restore.hide", "restore.show"] } } } });
  const { match } = startMatch(rules, { matchId: "test", seats: ["alice", "bob"], seed: 42 });
  expect(matchLegal(rules, match, "alice")).toEqual([restored]);
  for (const input of [short, restored]) {
    expect(validateAction(rules, match, input)).toEqual({ ok: true });
    expect(submit(rules, match, input).outcome.status).toBe("committed");
  }
  for (const input of [removed, { ...short, card: "B" }, { type: "play", seat: "alice" }]) {
    expect(validateAction(rules, match, input).ok).toBe(false);
    expect(submit(rules, match, input).outcome.status).toBe("rejected");
  }
});

test("an unvalidated replacement can still use the legal fallback after a rule rejection", () => {
  const action = { type: "play", seat: "alice", variant: "other" };
  const rules = loadRuleset([{
    manifest: {
      id: "alt", version: "0.1.0", engineApi: "^0.1",
      actions: [{ id: "play", handler: "act", validate: "validate" }],
      legal: "legal",
      actionInterceptors: [{ id: "alt.replace", action: "play", stage: "instead", handler: "replace" }],
    },
    handlers: {
      legal: () => [action],
      validate: (ctx: Ctx) => ctx.reject("WRONG_VARIANT"),
      replace: () => ({ action: "replace", result: null }),
      act: () => null,
    },
  }]);
  const { match } = startMatch(rules, { matchId: "test", seats: ["alice", "bob"], seed: 42 });
  expect(validateAction(rules, match, action)).toEqual({ ok: true });
  expect(submit(rules, match, action).outcome.status).toBe("committed");
});

test("unvalidated, unenumerated actions are default-deny in both validateAction() and resolve()", () => {
  // Case 1: ruleset.legal.length === 0
  const solo = loadRuleset([{
    manifest: {
      id: "nolegal", version: "0.1.0", engineApi: "^0.1",
      actions: [{ id: "secret", handler: "act" }],
    },
    handlers: { act: () => null },
  }]);
  const { match: m1 } = startMatch(solo, { matchId: "m1", seats: ["alice", "bob"], seed: 1 });
  const a1 = { type: "secret", seat: "alice" };
  expect(validateAction(solo, m1, a1)).toMatchObject({
    ok: false, error: { kind: "kernel", code: "INVALID_ACTION", params: { reason: "not_legal" } },
  });
  expect(submit(solo, m1, a1).outcome).toMatchObject({
    status: "rejected", error: { kind: "kernel", code: "INVALID_ACTION", params: { reason: "not_legal" } },
  });

  // Case 2: another plugin has legal, owner has no legal, action is not emitted
  const pair = loadRuleset([
    {
      manifest: {
        id: "core", version: "0.1.0", engineApi: "^0.1",
        actions: [{ id: "pass", handler: "act" }],
        legal: "legal",
      },
      handlers: {
        legal: (_ctx: Ctx, { seat }: { seat: string }) => [{ type: "pass", seat }],
        act: () => null,
      },
    },
    {
      manifest: {
        id: "ext", version: "0.1.0", engineApi: "^0.1",
        actions: [{ id: "sneak", handler: "act" }],
      },
      handlers: { act: () => null },
    },
  ]);
  const { match: m2 } = startMatch(pair, { matchId: "m2", seats: ["alice", "bob"], seed: 2 });
  const a2 = { type: "sneak", seat: "alice" };
  expect(validateAction(pair, m2, a2)).toMatchObject({
    ok: false, error: { kind: "kernel", code: "INVALID_ACTION", params: { reason: "not_legal" } },
  });
  expect(submit(pair, m2, a2).outcome).toMatchObject({
    status: "rejected", error: { kind: "kernel", code: "INVALID_ACTION", params: { reason: "not_legal" } },
  });
});
