import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";

export function assignRequestId(_request: Request, response: Response, next: () => void) {
  const requestId = randomUUID();
  response.locals.requestId = requestId;
  response.setHeader("X-Request-Id", requestId);
  next();
}

/** Opt-in 404 diagnostics. Only application route templates are logged. */
export function logNotFound(request: Request, response: Response, source?: string) {
  if (process.env.ROUTE_404_DIAGNOSTICS !== "1") return;
  const matchedPath = request.route?.path;
  const routeTemplate = matchedPath === undefined
    ? undefined
    : (Array.isArray(matchedPath) ? matchedPath : [matchedPath])
      .map(path => typeof path === "string" ? path : "<route-pattern>")
      .join("|");
  // Express route templates come from application code. For unmatched paths,
  // expose only their depth; never log URL text, params, query strings, or headers.
  const segmentCount = request.path.split("/").filter(Boolean).length;
  const safePath = routeTemplate ?? `<unmatched:${segmentCount}-segments>`;
  const routeSource = source ?? (routeTemplate ? `route:${routeTemplate}` : "app-catchall");
  console.info("[route 404 diagnostic]", {
    requestId: response.locals.requestId,
    method: request.method,
    path: safePath,
    status: 404,
    source: routeSource,
  });
}
