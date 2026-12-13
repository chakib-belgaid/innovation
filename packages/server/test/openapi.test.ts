import { describe, expect, test } from "bun:test";
import serverPkg from "../package.json";
import { createServer, OPENAPI_SPEC } from "../src/index.ts";
import { reqJson } from "./fixtures.ts";

function honoPathToOpenApi(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

function collectRefs(node: unknown, refs: string[]): void {
  if (typeof node !== "object" || node === null) return;
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, refs);
    return;
  }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "$ref" && typeof v === "string") {
      refs.push(v);
    } else {
      collectRefs(v, refs);
    }
  }
}

function resolvePointer(root: Record<string, unknown>, pointer: string): unknown {
  if (!pointer.startsWith("#/")) return undefined;
  const parts = pointer.slice(2).split("/");
  let cur: unknown = root;
  for (const part of parts) {
    if (typeof cur !== "object" || cur === null || !(part in (cur as Record<string, unknown>))) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

describe("Phase 3 — OpenAPI 3.1 spec and route parity", () => {
  test("GET /openapi.json serves valid OpenAPI 3.1.0 with every $ref resolving cleanly", async () => {
    const srv = createServer();
    try {
      const res = await reqJson<Record<string, unknown>>(srv.app, "GET", "/openapi.json");
      expect(res.status).toBe(200);
      expect(res.body.openapi).toBe("3.1.0");
      expect(OPENAPI_SPEC.info.version as string).toBe(serverPkg.version);
      expect(res.body).toEqual(OPENAPI_SPEC as unknown as Record<string, unknown>);

      const refs: string[] = [];
      collectRefs(res.body, refs);
      expect(refs.length).toBeGreaterThan(10);
      for (const ref of refs) {
        expect(resolvePointer(res.body, ref)).toBeDefined();
      }
    } finally {
      srv.close();
    }
  });

  test("every registered Hono route matches OPENAPI_SPEC.paths in both directions (zero drift)", () => {
    const srv = createServer();
    try {
      const registered = new Set<string>();
      for (const route of srv.app.routes) {
        const method = route.method.toLowerCase();
        if (method === "all") continue;
        registered.add(`${method} ${honoPathToOpenApi(route.path)}`);
      }

      const documented = new Set<string>();
      for (const [path, ops] of Object.entries(OPENAPI_SPEC.paths)) {
        for (const method of Object.keys(ops)) {
          documented.add(`${method.toLowerCase()} ${path}`);
        }
      }

      expect([...registered].sort()).toEqual([...documented].sort());
    } finally {
      srv.close();
    }
  });
});
