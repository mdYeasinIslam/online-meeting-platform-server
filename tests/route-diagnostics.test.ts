import assert from "node:assert/strict";
import test from "node:test";
import { logNotFound } from "../src/app/shared/route-diagnostics.js";

function captureDiagnostic(input: { path: string; routePath?: string }) {
  const rows: unknown[][] = [];
  const originalInfo = console.info;
  console.info = (...args: unknown[]) => { rows.push(args); };
  try {
    logNotFound(
      {
        path: input.path.split("?", 1)[0],
        originalUrl: input.path,
        method: "GET",
        route: input.routePath === undefined ? undefined : { path: input.routePath },
        baseUrl: "/api",
      } as never,
      { locals: { requestId: "safe-request-id" } } as never,
    );
  } finally {
    console.info = originalInfo;
  }
  return rows;
}

test("404 diagnostics omit sensitive unmatched path and query values", () => {
  const prior = process.env.ROUTE_404_DIAGNOSTICS;
  process.env.ROUTE_404_DIAGNOSTICS = "1";
  try {
    const secretPath = "/api/session/path-secret-token";
    const secretQuery = "query-secret-token";
    const rows = captureDiagnostic({ path: `${secretPath}?token=${secretQuery}` });
    assert.equal(rows.length, 1);
    const serialized = JSON.stringify(rows[0]);
    assert.equal(serialized.includes(secretPath), false);
    assert.equal(serialized.includes(secretQuery), false);
    assert.match(serialized, /<unmatched:3-segments>/);
    assert.match(serialized, /safe-request-id/);
  } finally {
    if (prior === undefined) delete process.env.ROUTE_404_DIAGNOSTICS;
    else process.env.ROUTE_404_DIAGNOSTICS = prior;
  }
});

test("matched 404 diagnostics use the Express route template", () => {
  const prior = process.env.ROUTE_404_DIAGNOSTICS;
  process.env.ROUTE_404_DIAGNOSTICS = "1";
  try {
    const secret = "path-secret-token";
    const rows = captureDiagnostic({ path: `/api/meetings/${secret}/join`, routePath: "/:roomId/join" });
    const serialized = JSON.stringify(rows[0]);
    assert.equal(serialized.includes("/:roomId/join"), true);
    assert.equal(serialized.includes(secret), false);
  } finally {
    if (prior === undefined) delete process.env.ROUTE_404_DIAGNOSTICS;
    else process.env.ROUTE_404_DIAGNOSTICS = prior;
  }
});

test("404 diagnostics stay disabled unless explicitly enabled", () => {
  const prior = process.env.ROUTE_404_DIAGNOSTICS;
  delete process.env.ROUTE_404_DIAGNOSTICS;
  try {
    assert.deepEqual(captureDiagnostic({ path: "/api/sensitive/token" }), []);
  } finally {
    if (prior === undefined) delete process.env.ROUTE_404_DIAGNOSTICS;
    else process.env.ROUTE_404_DIAGNOSTICS = prior;
  }
});
