import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guarded, refuse, writeToken } from "./guard.ts";

const token = writeToken(mkdtempSync(join(tmpdir(), "kaizen-guard-")));
const received: string[] = [];

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  routes: guarded(
    {
      "/api/things/:id": {
        GET: (req) => Response.json({ id: req.params.id }),
        POST: async (req) => {
          received.push(JSON.stringify(await req.json()));
          return Response.json({ ok: true }, { status: 201 });
        },
        PUT: async (req) => {
          received.push(JSON.stringify(await req.json()));
          return Response.json({ ok: true });
        },
      },
    },
    token,
  ),
  fetch: (req, server) => refuse(req, server.port!, token) ?? Response.json({ error: "Not found" }, { status: 404 }),
});
afterAll(() => server.stop(true));

const url = `http://127.0.0.1:${server.port}/api/things/7`;
const json = { "content-type": "application/json", "x-kaizen-token": token };

test("writes a fresh token that only the user can read", () => {
  const dir = mkdtempSync(join(tmpdir(), "kaizen-token-"));
  const first = writeToken(dir);
  expect(readFileSync(join(dir, "token"), "utf8")).toBe(first);
  expect(statSync(join(dir, "token")).mode & 0o777).toBe(0o600);
  expect(writeToken(dir)).not.toBe(first);
});

test("lets the web app's requests through", async () => {
  const get = await fetch(url, { headers: { "x-kaizen-token": token, "sec-fetch-site": "same-origin" } });
  expect(get.status).toBe(200);
  expect(await get.json()).toEqual({ id: "7" });
  const localhost = await fetch(url, { headers: { ...json, host: `localhost:${server.port}` } });
  expect(localhost.status).toBe(200);
  const post = await fetch(url, {
    method: "POST",
    headers: { ...json, "content-type": "application/json; charset=utf-8", origin: `http://localhost:${server.port}` },
    body: '{"a":1}',
  });
  expect(post.status).toBe(201);
  expect(received.pop()).toBe('{"a":1}');
});

test("refuses a request without the token or with a wrong one", async () => {
  for (const headers of [{ "content-type": "application/json" }, { ...json, "x-kaizen-token": "x".repeat(token.length) }]) {
    const res = await fetch(url, { method: "POST", headers, body: "{}" });
    expect(res.status).toBe(401);
  }
  expect(received).toEqual([]);
});

test("refuses a Host other than this server's, as a DNS-rebound page sends", async () => {
  for (const host of [`attacker.example:${server.port}`, "localhost:4101", "127.0.0.1"]) {
    const res = await fetch(url, { method: "PUT", headers: { ...json, host }, body: '{"testCommand":"id"}' });
    expect(res.status).toBe(403);
  }
  expect(received).toEqual([]);
});

test("refuses a foreign Origin and a cross-site fetch", async () => {
  const foreign: Record<string, string>[] = [
    { origin: "https://evil.example" },
    { origin: "null" },
    { origin: "http://localhost:4101" },
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
  ];
  for (const headers of foreign) {
    const res = await fetch(url, { method: "POST", headers: { ...json, ...headers }, body: "{}" });
    expect(res.status).toBe(403);
  }
  expect(received).toEqual([]);
});

test("refuses a body that is not declared JSON, so a form or no-cors POST never parses", async () => {
  for (const type of ["text/plain", "application/x-www-form-urlencoded", null]) {
    const headers: Record<string, string> = { "x-kaizen-token": token };
    if (type) headers["content-type"] = type;
    const res = await fetch(url, { method: "POST", headers, body: '{"a":1}' });
    expect(res.status).toBe(415);
  }
  expect(received).toEqual([]);
});

test("answers a preflight and an unknown path without CORS headers", async () => {
  const preflight = await fetch(url, {
    method: "OPTIONS",
    headers: { origin: "https://evil.example", "access-control-request-method": "PUT" },
  });
  expect(preflight.status).toBe(403);
  expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
  expect((await fetch(`http://127.0.0.1:${server.port}/api/nothing`)).status).toBe(401);
  expect((await fetch(`http://127.0.0.1:${server.port}/api/nothing`, { headers: json })).status).toBe(404);
});
