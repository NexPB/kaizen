import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentEnv, buildPrompt, toEvents } from "./agent.ts";
import type { PullRequest, ReviewComment } from "./types.ts";

const pr = {
  url: "https://github.com/o/r/pull/7",
  title: "Add thing",
  headRef: "feat",
  baseRef: "main",
} as PullRequest;

const comment = (overrides: Partial<ReviewComment>): ReviewComment => ({
  id: 1,
  prId: 1,
  path: "lib/a.ex",
  side: "new",
  line: 12,
  startSide: null,
  startLine: null,
  baseSha: null,
  commitSha: "abcdef1234",
  body: "rename this",
  runId: null,
  createdAt: "",
  ...overrides,
});

test("prompt numbers comments and says which side of the diff each is on", () => {
  const prompt = buildPrompt(pr, [comment({}), comment({ side: "old", line: 3, body: "why\nremoved?" })]);
  expect(prompt).toContain("1. lib/a.ex, line 12 at commit abcdef1\n   > rename this");
  expect(prompt).toContain("2. lib/a.ex, line 3 of the base version, a line this PR removed\n   > why\n   > removed?");
  expect(prompt).toContain("Do not push.");
});

test("a removed line on a round's diff names the commit it was removed from and by", () => {
  const prompt = buildPrompt(pr, [comment({ side: "old", line: 4, baseSha: "1111111aaa", commitSha: "2222222bbb" })]);
  expect(prompt).toContain("1. lib/a.ex, line 4 at commit 1111111, a line removed by commit 2222222");
});

test("a multi-line comment names its range, across sides when it spans both", () => {
  const prompt = buildPrompt(pr, [
    comment({ startSide: "new", startLine: 10 }),
    comment({ side: "old", line: 6, startSide: "old", startLine: 4 }),
    comment({ startSide: "old", startLine: 9, baseSha: "1111111aaa", commitSha: "2222222bbb" }),
  ]);
  expect(prompt).toContain("1. lib/a.ex, lines 10 to 12 at commit abcdef1\n");
  expect(prompt).toContain("2. lib/a.ex, lines 4 to 6 of the base version, lines this PR removed\n");
  expect(prompt).toContain("3. lib/a.ex, from removed line 9 at commit 1111111 to line 12 at commit 2222222\n");
});

test("assistant messages become text and tool events", () => {
  const assistant = {
    type: "assistant",
    message: {
      content: [
        { type: "text", text: " Looking at it. " },
        { type: "tool_use", name: "Edit", input: { file_path: "/wt/lib/a.ex", old_string: "x" } },
        { type: "tool_use", name: "Bash", input: { command: "git commit -m 'rename'" } },
        { type: "thinking", thinking: "…" },
      ],
    },
  };
  expect(toEvents(assistant, "/wt")).toEqual([
    { kind: "text", text: "Looking at it." },
    { kind: "tool", text: "Edit lib/a.ex" },
    { kind: "tool", text: "Bash git commit -m 'rename'" },
  ]);
  expect(toEvents({ type: "result", result: "1. renamed", is_error: false }, "/wt")).toEqual([]);
  expect(toEvents({ type: "system" }, "/wt")).toEqual([]);
});

test("the agent's env comes from an untrusted mise.toml, without the server's CLAUDE variables", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kaizen-mise-"));
  writeFileSync(join(dir, "mise.toml"), '[env]\nKAIZEN_PROBE = "from mise"\n');
  process.env.CLAUDE_PROBE = "1";

  const env = await agentEnv(dir);

  expect(env.KAIZEN_PROBE).toBe("from mise");
  expect(env.MISE_TRUSTED_CONFIG_PATHS).toBe(dir);
  expect(env.CLAUDE_PROBE).toBeUndefined();
});
