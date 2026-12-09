import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentEnv, buildPrompt, parseReport, toEvents } from "./agent.ts";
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

test("prompt names comments by id and says which side of the diff each is on", () => {
  const prompt = buildPrompt(pr, [comment({}), comment({ id: 2, side: "old", line: 3, body: "why\nremoved?" })]);
  expect(prompt).toContain("#1 lib/a.ex, line 12 at commit abcdef1\n   > rename this");
  expect(prompt).toContain("#2 lib/a.ex, line 3 of the base version, a line this PR removed\n   > why\n   > removed?");
  expect(prompt).toContain("Do not push.");
});

test("a removed line on a round's diff names the commit it was removed from and by", () => {
  const prompt = buildPrompt(pr, [comment({ side: "old", line: 4, baseSha: "1111111aaa", commitSha: "2222222bbb" })]);
  expect(prompt).toContain("#1 lib/a.ex, line 4 at commit 1111111, a line removed by commit 2222222");
});

test("a multi-line comment names its range, across sides when it spans both", () => {
  const prompt = buildPrompt(pr, [
    comment({ startSide: "new", startLine: 10 }),
    comment({ id: 2, side: "old", line: 6, startSide: "old", startLine: 4 }),
    comment({ id: 3, startSide: "old", startLine: 9, baseSha: "1111111aaa", commitSha: "2222222bbb" }),
  ]);
  expect(prompt).toContain("#1 lib/a.ex, lines 10 to 12 at commit abcdef1\n");
  expect(prompt).toContain("#2 lib/a.ex, lines 4 to 6 of the base version, lines this PR removed\n");
  expect(prompt).toContain("#3 lib/a.ex, from removed line 9 at commit 1111111 to line 12 at commit 2222222\n");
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
        { type: "tool_use", name: "StructuredOutput", input: { comments: [] } },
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

const made = ["aaaaaaa1111", "bbbbbbb2222"];

test("a report becomes one reply per comment with its commits' full SHAs", () => {
  const report = {
    comments: [
      { id: 1, action: "changed", commits: ["AAAAAAA", "bbbbbbb2222"], reason: " Renamed it. " },
      { id: 2, action: "declined", commits: [], reason: "It is used elsewhere." },
    ],
  };

  expect(parseReport(report, [1, 2], made)).toEqual({
    replies: [
      { commentId: 1, action: "changed", commits: ["aaaaaaa1111", "bbbbbbb2222"], reason: "Renamed it." },
      { commentId: 2, action: "declined", commits: [], reason: "It is used elsewhere." },
    ],
    problems: [],
  });
});

test("report entries that do not match the round are dropped, and silent comments are named", () => {
  const report = {
    comments: [
      { id: 9, action: "changed", commits: ["aaaaaaa"], reason: "r" },
      { id: 1, action: "changed", commits: ["ccccccc"], reason: "r" },
      { id: 2, action: "no_change", commits: ["bbbbbbb"], reason: "r" },
      { id: 4, action: "no_change", commits: [], reason: "r" },
      { id: 4, action: "declined", commits: [], reason: "r" },
    ],
  };

  const { replies, problems } = parseReport(report, [1, 2, 3, 4], made);

  expect(replies).toEqual([{ commentId: 4, action: "no_change", commits: [], reason: "r" }]);
  expect(problems).toEqual([
    "Ignored the agent's report on #9: no such comment in this round",
    "Ignored the agent's report on #1: commit ccccccc is not one this round made",
    "Ignored the agent's report on #2: no_change with 1 commits",
    "Ignored the agent's report on #4: reported twice",
    "The agent did not report on #3",
  ]);
  expect(parseReport("nope", [1], made).problems).toEqual(["The agent's report has no comments list"]);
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
