import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "./exec.ts";
import type { TerminalEvent } from "./types.ts";

const API_REVISION = 31;
const TERMINAL = "com.superlogical.terminal";
const DATA_PROTOCOL = "rex.data.terminal.v1";
const WELCOME = 0x81;
const TIMEOUT_MS = 10_000;
const SCREEN_ATTEMPTS = 5;
const REREAD_MS = 1000;

type Reply = { type: string; id?: string; payload?: unknown; error?: { message: string } };
type SessionEvent = { payload: { type: string; payload: { event?: { type: string; payload: { block_id?: string; name?: string } } } } };
type StatusRecord = { state: string; kind?: string; msg?: string };
type Mirror = {
  type: (data: string) => Promise<unknown>;
  claim: (size: Size) => Promise<unknown>;
  release: () => Promise<unknown>;
};
type Size = { cols: number; rows: number };

const links = new Map<string, string>();
/** The open mirrors of each terminal. */
const mirrors = new Map<string, Set<Mirror>>();

function mirrorOf(blockId: string): Mirror {
  const [mirror] = mirrors.get(blockId) ?? [];
  if (!mirror) throw new Error("The terminal is not connected");
  return mirror;
}

/** A path to `socket` without spaces: Bun looks a percent-encoded `ws+unix:` path up as it is written. */
function linkTo(socket: string): string {
  const known = links.get(socket);
  if (known) return known;
  const link = join(mkdtempSync(join(tmpdir(), "kaizen-rex-")), "s");
  symlinkSync(socket, link);
  links.set(socket, link);
  return link;
}

async function rexJson<T>(...args: string[]): Promise<T> {
  return JSON.parse(await exec(["rex", ...args, "--json"], { env: process.env })) as T;
}

/**
 * Types `data` into the mirrored terminal `blockId`, escape sequences for keys included. Resolves once Rex has queued it.
 * Rejects when no mirror of the terminal is open.
 */
export async function typeInTerminal(blockId: string, data: string): Promise<void> {
  await mirrorOf(blockId).type(data);
}

/**
 * Gives the mirrored terminal `blockId` the size `size` in place of the one it has in Rex, or with null gives it back
 * to Rex, as closing the mirror does. Rejects when no mirror of the terminal is open.
 */
export async function sizeTerminal(blockId: string, size: Size | null): Promise<void> {
  const mirror = mirrorOf(blockId);
  await (size ? mirror.claim(size) : mirror.release());
}

/**
 * Streams the Rex terminal `blockId` to `emit` without taking its size or focus (`sizeTerminal` does), until `signal` aborts or the
 * terminal closes, which emits `closed`. Resolves once the terminal's screen is emitted.
 * Rejects when Rex or the terminal cannot be reached.
 */
export async function mirrorTerminal(blockId: string, emit: (event: TerminalEvent) => void, signal: AbortSignal): Promise<void> {
  const [{ endpoint }, { session_id }] = await Promise.all([
    rexJson<{ endpoint: string }>("whoami"),
    // Rex looks a block up in the caller's own session unless `-s` names another, which a block's ID also does.
    rexJson<{ session_id: string }>("block", "inspect", blockId, "-s", blockId),
  ]);
  if (!endpoint.startsWith("unix://")) throw new Error("Kaizen mirrors terminals of a local Rex server only");
  const socket = linkTo(decodeURIComponent(new URL(endpoint).pathname));
  const sockets: WebSocket[] = [];
  const connect = (path: string, protocol: string) => {
    const ws = new WebSocket(`ws+unix://${socket}:${path}`, protocol);
    ws.binaryType = "arraybuffer";
    sockets.push(ws);
    return ws;
  };

  const { promise: ready, resolve, reject } = Promise.withResolvers<void>();
  const waiting = new Map<string, (reply: Reply) => void>();
  let over = false;
  let reread: ReturnType<typeof setTimeout> | undefined;
  const end = (error?: Error) => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    clearTimeout(reread);
    signal.removeEventListener("abort", abort);
    for (const ws of sockets) ws.close(1000);
    for (const answer of waiting.values()) answer({ type: "response", error: { message: "the terminal closed" } });
    const others = mirrors.get(blockId);
    others?.delete(mirror);
    if (others?.size === 0) mirrors.delete(blockId);
    if (error) reject(error);
    else resolve();
  };
  const abort = () => end();
  let theme: Record<string, unknown> | null = null;
  const mirror: Mirror = {
    type: (data) => callTerminal("write", { data }),
    claim: async ({ cols, rows }) => {
      // A terminal takes its owner's colors too, so it keeps the ones it has.
      if (theme) await callTerminal("set_theme", theme);
      await callTerminal("resize", { columns: cols, rows });
      await call("session.own_block", { block_ids: [blockId] });
    },
    release: () => call("session.disown_block", { block_ids: [blockId] }),
  };
  const timer = setTimeout(() => end(new Error("Rex did not answer in time")), TIMEOUT_MS);
  const lost = () => {
    if (over) return;
    emit({ kind: "closed" });
    end(new Error("The Rex terminal closed"));
  };
  if (signal.aborted) return end();
  signal.addEventListener("abort", abort);

  const control = connect("/api/control", "rex.control.v1");
  let calls = 0;
  const call = <T>(method: string, args: Record<string, unknown> = {}): Promise<T> =>
    new Promise((done, fail) => {
      const id = String(++calls);
      waiting.set(id, (reply) => {
        if (reply.error) fail(new Error(`Rex: ${reply.error.message}`));
        else done(reply.payload as T);
      });
      control.send(JSON.stringify({ type: "request", id, method, payload: { session_id, ...args } }));
    });
  const callTerminal = <T>(method: string, args: Record<string, unknown>) =>
    call<T>(`${TERMINAL}.${method}`, { block_id: blockId, args });

  async function readScreen(): Promise<string> {
    const options = { format: "vt", max_bytes: 900_000, extra_cursor: true, extra_modes: true, extra_style: true, extra_scrolling_region: true };
    const first = await callTerminal<{ content: string; id?: number }>("format", options);
    let screen = first.content;
    let eof = !first.id;
    while (!eof) {
      const next = await callTerminal<{ data: string; eof: boolean }>("blob_read", {
        id: first.id,
        offset: Buffer.byteLength(screen),
        max_bytes: 900_000,
      });
      screen += next.data;
      eof = next.eof;
    }
    return screen;
  }

  let mirroring = false;
  let reading = false;
  let outputWhileReading = false;
  // The screen holds the output before it. Output that arrives during the read may or may not be in it, so read again.
  async function showScreen() {
    if (reading) {
      outputWhileReading = true;
      return;
    }
    clearTimeout(reread);
    reading = true;
    mirroring = false;
    let screen = "";
    for (let attempt = 0; attempt < SCREEN_ATTEMPTS; attempt++) {
      outputWhileReading = false;
      screen = await readScreen();
      if (!outputWhileReading) break;
    }
    reading = false;
    if (over) return;
    emit({ kind: "screen", data: Buffer.from(screen).toString("base64") });
    mirroring = true;
    mirrors.set(blockId, (mirrors.get(blockId) ?? new Set()).add(mirror));
    clearTimeout(timer);
    // The screen may lack output of a program that never paused, so it is read again until one read is quiet.
    if (outputWhileReading) reread = setTimeout(() => void showScreen().catch(lost), REREAD_MS);
    resolve();
  }

  async function showStatus() {
    const { records } = await callTerminal<{ records: StatusRecord[] }>("program_status", {});
    const record = records[0];
    if (record && !over) emit({ kind: "status", state: record.state, waitsFor: record.kind ?? null, message: record.msg ?? null });
  }

  function output(bytes: Buffer) {
    if (bytes.length === 0) return;
    if (mirroring) emit({ kind: "output", data: bytes.toString("base64") });
    else outputWhileReading = true;
  }

  let prefix = Buffer.alloc(0);
  let pending = Buffer.alloc(0);
  let pastSnapshot = false;
  // Rex's messages carry the connection's nonce, which no program knows. The first one, a resize, ends the snapshot.
  function read(chunk: Buffer) {
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
      const start = pending.indexOf(prefix);
      if (start === -1) {
        const escape = pending.lastIndexOf(0x1b);
        const partial = escape !== -1 && prefix.indexOf(pending.subarray(escape)) === 0;
        const until = partial ? escape : pending.length;
        if (pastSnapshot) output(pending.subarray(0, until));
        pending = pending.subarray(until);
        return;
      }
      if (pastSnapshot) output(pending.subarray(0, start));
      pending = pending.subarray(start);
      const stop = pending.indexOf("\x1b\\", prefix.length);
      if (stop === -1) return;
      const message = JSON.parse(pending.toString("utf8", prefix.length, stop)) as { type: string } & Size & Record<string, unknown>;
      pending = pending.subarray(stop + 2);
      if (message.type === "resize") emit({ kind: "resize", cols: message.cols, rows: message.rows });
      if (message.type === "theme") {
        const { type: _, ...colors } = message;
        theme = colors;
        const color = (name: string) => (typeof message[name] === "string" ? `#${message[name].replace("#", "")}` : null);
        const palette = ((message.palette as string[] | null | undefined) ?? []).map((entry) => {
          const [index, value] = entry.split("=") as [string, string];
          return [Number(index), `#${value.replace("#", "")}`] as [number, string];
        });
        emit({ kind: "theme", foreground: color("foreground"), background: color("background"), cursor: color("cursor"), palette });
      }
      if (!pastSnapshot) {
        pastSnapshot = true;
        showScreen()
          .then(() => showStatus().catch(() => {}))
          .catch(end);
      } else if (message.type === "resize") {
        // xterm.js wraps lines again in its own way, so the screen comes from Rex.
        showScreen().catch(lost);
      }
    }
  }

  async function openStream() {
    await call("session.attach");
    const { ticket } = await call<{ ticket: string }>("data.connect", { block_id: blockId, data_ref_id: "terminal", subprotocol: DATA_PROTOCOL });
    if (over) return;
    const data = connect("/api/data", DATA_PROTOCOL);
    let welcomed = false;
    data.onopen = () => data.send(Buffer.concat([Buffer.from([0x01]), Buffer.from(ticket, "base64url")]));
    data.onclose = lost;
    data.onmessage = ({ data: message }) => {
      if (over) return;
      const bytes = Buffer.from(message as ArrayBuffer);
      if (welcomed) return read(bytes);
      if (bytes[0] !== WELCOME) return end(new Error(`Rex refused the terminal's stream (reason ${bytes[1]})`));
      welcomed = true;
      prefix = Buffer.from(`\x1b_rex1;${bytes.readBigUInt64LE(24)};`);
    };
  }

  control.onopen = () =>
    control.send(JSON.stringify({ type: "hello", api_revision: API_REVISION, client: { kind: "other", platform: "web", name: "kaizen" } }));
  control.onclose = lost;
  control.onmessage = ({ data }) => {
    const message = JSON.parse(data as string) as Reply;
    if (message.type === "welcome") openStream().catch(end);
    if (message.type === "event") {
      const { event } = (message as unknown as SessionEvent).payload.payload;
      const changed = event?.type === "block_event" && event.payload.block_id === blockId && event.payload.name === "program_status_changed";
      if (changed) showStatus().catch(() => {});
    }
    if (message.type !== "response") return;
    const answer = waiting.get(message.id!);
    waiting.delete(message.id!);
    // CodeQL's js/unvalidated-dynamic-method-call accepts only this form of the check.
    if (typeof answer === "function") answer(message);
  };
  return ready;
}
