import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { BunRequest, Server } from "bun";

export const TOKEN_HEADER = "x-kaizen-token";

/** Generates a new API token and writes it to `<dir>/token`, readable by the user only. */
export function writeToken(dir: string): string {
  const token = randomBytes(32).toString("hex");
  const path = resolve(dir, "token");
  const tmp = `${path}.${process.pid}`;
  writeFileSync(tmp, token, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return token;
}

function refused(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}

function sameSecret(given: string | null, token: string): boolean {
  if (given === null) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Answers a request that a web page could have sent or that lacks the token, or returns null to let it through.
 * 403: a Host other than localhost or 127.0.0.1 on `port`, or a foreign Origin or Sec-Fetch-Site.
 * 401: no or a wrong `X-Kaizen-Token`. 415: a method other than GET or HEAD without `Content-Type: application/json`.
 */
export function refuse(req: Request, port: number, token: string): Response | null {
  const own = [`localhost:${port}`, `127.0.0.1:${port}`];
  if (!own.includes(req.headers.get("host")?.toLowerCase() ?? "")) return refused(403, "Unknown Host");
  const origin = req.headers.get("origin");
  if (origin !== null && !own.some((host) => origin === `http://${host}`)) return refused(403, "Foreign Origin");
  const site = req.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return refused(403, "Cross-site request");
  if (!sameSecret(req.headers.get(TOKEN_HEADER), token)) return refused(401, "Missing or wrong X-Kaizen-Token");
  const type = req.headers.get("content-type")?.split(";")[0]!.trim().toLowerCase();
  if (req.method !== "GET" && req.method !== "HEAD" && type !== "application/json") {
    return refused(415, "Expected Content-Type: application/json");
  }
  return null;
}

type Handler<P extends string> = (req: BunRequest<P>, server: Server<undefined>) => Response | Promise<Response>;
type Routes<R extends string> = { [P in R]: Partial<Record<Bun.Serve.HTTPMethod, Handler<P>>> };

/** Wraps every handler in `routes` so that a request `refuse` answers never reaches it. */
export function guarded<R extends string>(routes: Routes<R>, token: string): Routes<R> {
  for (const methods of Object.values(routes as unknown as Record<string, Record<string, Handler<string>>>)) {
    for (const [method, handler] of Object.entries(methods)) {
      methods[method] = (req, server) => refuse(req, server.port!, token) ?? handler(req, server);
    }
  }
  return routes;
}
