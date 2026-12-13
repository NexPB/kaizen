import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamMessage } from "./agent.ts";
import { ForkTail } from "./forks.ts";

const call = (name: string) =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input: {} }] } }) + "\n";

test("reads forks' transcripts as they grow, skipping Agent calls' and earlier replies'", async () => {
  const projects = mkdtempSync(join(tmpdir(), "forks-"));
  const session = crypto.randomUUID();
  const dir = join(projects, "-repo", session, "subagents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "agent-old.meta.json"), "{}");
  writeFileSync(join(dir, "agent-old.jsonl"), call("Old"));

  const seen: string[] = [];
  const tail = new ForkTail(session, (m: StreamMessage) => seen.push(m.message!.content![0]!.name!), projects);
  await tail.start();
  await tail.drain();
  expect(tail.tailed).toBe(false);

  writeFileSync(join(dir, "agent-fork.meta.json"), "{}");
  writeFileSync(join(dir, "agent-fork.jsonl"), call("Read") + JSON.stringify({ type: "user" }) + "\n" + '{"type":"assis');
  writeFileSync(join(dir, "agent-tool.meta.json"), JSON.stringify({ toolUseId: "toolu_1" }));
  writeFileSync(join(dir, "agent-tool.jsonl"), call("Glob"));
  await tail.drain();
  expect(seen).toEqual(["Read"]);

  appendFileSync(join(dir, "agent-fork.jsonl"), call("Bash").slice('{"type":"assis'.length));
  await tail.drain();
  expect(seen).toEqual(["Read", "Bash"]);
  expect(tail.tailed).toBe(true);
});

test("starts before Claude has made its projects folder, and reads the forks once it has", async () => {
  const projects = join(mkdtempSync(join(tmpdir(), "forks-")), "projects");
  const session = crypto.randomUUID();
  const seen: string[] = [];
  const tail = new ForkTail(session, (m: StreamMessage) => seen.push(m.message!.content![0]!.name!), projects);
  await tail.start();

  const dir = join(projects, "-repo", session, "subagents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "agent-fork.meta.json"), "{}");
  writeFileSync(join(dir, "agent-fork.jsonl"), call("Read"));
  await tail.drain();
  expect(seen).toEqual(["Read"]);
});
