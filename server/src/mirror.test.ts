import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { mirrorTerminal, typeInTerminal } from "./mirror.ts";
import type { TerminalEvent } from "./types.ts";

type Link = { path: string };

// A stand-in Rex server. `onRead` runs before each answer to `format`, whose content is the next of `screens`.
const NONCE = 7n;
const dir = join(mkdtempSync(join(tmpdir(), "kaizen-rex-")), "with space");
mkdirSync(dir);
const socket = join(dir, "server.sock");
const message = (body: object, nonce = NONCE) => `\x1b_rex1;${nonce};${JSON.stringify(body)}\x1b\\`;
const resize = message({ type: "resize", cols: 80, rows: 24 });
const fake = { reject: false, screens: [] as string[], onRead: () => {}, data: null as ServerWebSocket<Link> | null, open: 0, typed: [] as unknown[] };
const send = (text: string) => fake.data!.send(Buffer.from(text));

const rex = Bun.serve<Link>({
  unix: socket,
  fetch(req, server) {
    const { pathname } = new URL(req.url);
    const protocol = req.headers.get("sec-websocket-protocol")!;
    server.upgrade(req, { data: { path: pathname }, headers: { "sec-websocket-protocol": protocol } });
  },
  websocket: {
    open: () => void fake.open++,
    close: () => void fake.open--,
    message(ws, raw) {
      if (ws.data.path === "/api/data") {
        fake.data = ws;
        if (fake.reject) return void ws.send(Buffer.from([0x82, 0x03]));
        const welcome = Buffer.alloc(32);
        welcome[0] = 0x81;
        welcome.writeBigUInt64LE(NONCE, 24);
        ws.send(welcome);
        send(`GHOSTSNP\x1b_junk${resize.slice(0, 9)}`);
        send(resize.slice(9));
        return;
      }
      const { type, id, method, payload: args } = JSON.parse(raw as string);
      if (type === "hello") return void ws.send(JSON.stringify({ type: "welcome" }));
      let payload = {};
      if (method === "com.superlogical.terminal.write") fake.typed.push(args);
      if (method === "data.connect") payload = { ticket: Buffer.alloc(16).toString("base64url") };
      if (method === "com.superlogical.terminal.format") {
        fake.onRead();
        payload = { content: fake.screens.shift() ?? "screen" };
      }
      setTimeout(() => ws.send(JSON.stringify({ type: "response", id, payload })), 20);
    },
  },
});

const path = process.env.PATH;
beforeAll(() => {
  const bin = mkdtempSync(join(tmpdir(), "kaizen-bin-"));
  const endpoint = `unix://${encodeURI(socket)}`;
  writeFileSync(join(bin, "rex"), `#!/bin/sh\necho '{"endpoint":"${endpoint}","session_id":"session:1"}'\n`);
  chmodSync(join(bin, "rex"), 0o755);
  process.env.PATH = `${bin}:${path}`;
});
afterAll(() => {
  process.env.PATH = path;
  rex.stop(true);
});
beforeEach(() => {
  Object.assign(fake, { reject: false, screens: [], onRead: () => {}, data: null, typed: [] });
});

const text = (event: TerminalEvent) => ("data" in event ? `${event.kind}: ${Buffer.from(event.data, "base64")}` : event.kind);
async function until(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(5);
}

test("a mirror shows the screen, then the output without Rex's messages, and leaves when aborted", async () => {
  const events: TerminalEvent[] = [];
  const stop = new AbortController();
  await mirrorTerminal("block:1", (e) => events.push(e), stop.signal);
  expect(events.map(text)).toEqual(["resize", "screen: screen"]);

  const theme = message({ type: "theme", foreground: "ffffff", palette: ["1=#cc0000"] });
  send(`a${theme.slice(0, 4)}`);
  send(`${theme.slice(4)}b${message({ type: "resize", cols: 1, rows: 1 }, 8n)}`);
  await until(() => events.length === 5);
  expect(events[3]).toEqual({ kind: "theme", foreground: "#ffffff", background: null, cursor: null, palette: [[1, "#cc0000"]] });
  expect([text(events[2]!), text(events[4]!)]).toEqual(["output: a", `output: b${message({ type: "resize", cols: 1, rows: 1 }, 8n)}`]);

  stop.abort();
  await until(() => fake.open === 0);
  expect(fake.open).toBe(0);
  expect(events).toHaveLength(5);
});

test("output that arrives while the screen is read makes the mirror read it again", async () => {
  const events: TerminalEvent[] = [];
  const stop = new AbortController();
  fake.screens = ["old", "new"];
  fake.onRead = () => {
    if (fake.screens.length === 2) send("late");
  };
  await mirrorTerminal("block:1", (e) => events.push(e), stop.signal);
  expect(events.map(text)).toEqual(["resize", "screen: new"]);
  stop.abort();
});

test("a terminal that closes ends the mirror", async () => {
  const events: TerminalEvent[] = [];
  await mirrorTerminal("block:1", (e) => events.push(e), new AbortController().signal);
  fake.data!.close(4000, "block closed");
  await until(() => events.at(-1)?.kind === "closed");
  expect(events.at(-1)).toEqual({ kind: "closed" });
  await until(() => fake.open === 0);
  expect(fake.open).toBe(0);
});

test("typing reaches the terminal while any mirror of it is open", async () => {
  const [first, second] = [new AbortController(), new AbortController()];
  await mirrorTerminal("block:1", () => {}, first.signal);
  await mirrorTerminal("block:1", () => {}, second.signal);
  await typeInTerminal("block:1", "y\r");
  second.abort();
  await typeInTerminal("block:1", "\x1b[A");
  const typed = (data: string) => ({ session_id: "session:1", block_id: "block:1", args: { data } });
  expect(fake.typed).toEqual([typed("y\r"), typed("\x1b[A")]);
  first.abort();
  await expect(typeInTerminal("block:1", "x")).rejects.toThrow("not connected");
});

test("a stream Rex refuses rejects", async () => {
  fake.reject = true;
  await expect(mirrorTerminal("block:1", () => {}, new AbortController().signal)).rejects.toThrow("reason 3");
});
