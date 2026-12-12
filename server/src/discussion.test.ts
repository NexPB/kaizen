import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendDiscussionEvent, insertDiscussion, latestDiscussion, upsertPullRequest } from "./db.ts";
import {
  ask,
  commentOnGitHub,
  DiscussionError,
  reviewPathFor,
  showDiscussion,
  showLatestDiscussion,
  startCodeReview,
} from "./discussion.ts";
import { git } from "./git.ts";
import { OutsideDiffError, type LineComment } from "./github.ts";

const meta = { title: "t", author: "a", state: "OPEN", isDraft: false, baseRef: "main", headRef: "f", headSha: "aaa" };

test("keeps a discussion's events in order and shows the PR's latest", () => {
  const pr = upsertPullRequest("https://github.com/o/talk/pull/1", { owner: "o", repo: "talk", number: 1 }, meta);
  expect(latestDiscussion(pr.id)).toBeNull();

  const first = insertDiscussion(pr.id, crypto.randomUUID(), "aaa");
  appendDiscussionEvent(first.id, "user", "/code-review 1");
  appendDiscussionEvent(first.id, "text", "No bugs");
  expect(showDiscussion(first.id)?.events.map((e) => [e.seq, e.kind, e.text])).toEqual([
    [1, "user", "/code-review 1"],
    [2, "text", "No bugs"],
  ]);
  expect(showDiscussion(first.id)).not.toHaveProperty("sessionId");

  const second = insertDiscussion(pr.id, crypto.randomUUID(), "bbb");
  expect(latestDiscussion(pr.id)?.id).toBe(second.id);
});

test("refuses a question in a discussion a newer code review replaced", () => {
  const pr = upsertPullRequest("https://github.com/o/talk/pull/2", { owner: "o", repo: "talk", number: 2 }, meta);
  const old = insertDiscussion(pr.id, crypto.randomUUID(), "aaa");
  insertDiscussion(pr.id, crypto.randomUUID(), "bbb");

  expect(() => ask(old.id, pr, "Why?")).toThrow(DiscussionError);
  expect(showDiscussion(old.id)?.events).toEqual([]);
});

test("posts a finding on GitHub at the reviewed head once, and a later review of that head sees it", async () => {
  const pr = upsertPullRequest("https://github.com/o/talk/pull/3", { owner: "o", repo: "talk", number: 3 }, meta);
  const review = insertDiscussion(pr.id, crypto.randomUUID(), "aaa");
  const sent: LineComment[] = [];
  const post = {
    line: async (_: unknown, comment: LineComment) => {
      sent.push(comment);
      return `https://github.com/o/talk/pull/3#discussion_r${sent.length}`;
    },
    conversation: async () => "unused",
  };

  const lines = { path: "a.ts", startLine: 3, line: 5 };
  const after = await commentOnGitHub(review.id, pr, lines, "Fix this", post);
  expect(sent).toEqual([{ commitSha: "aaa", path: "a.ts", startLine: 3, line: 5, body: "Fix this" }]);
  expect(after.githubComments).toEqual([{ path: "a.ts", line: 5, url: "https://github.com/o/talk/pull/3#discussion_r1" }]);

  await expect(commentOnGitHub(review.id, pr, lines, "Again", post)).rejects.toThrow(DiscussionError);
  const again = insertDiscussion(pr.id, crypto.randomUUID(), "aaa");
  expect(showDiscussion(again.id)?.githubComments).toHaveLength(1);
  expect(showDiscussion(insertDiscussion(pr.id, crypto.randomUUID(), "bbb").id)?.githubComments).toEqual([]);
});

test("posts a finding GitHub refuses on the diff to the PR's conversation, under a link to its lines", async () => {
  const pr = upsertPullRequest("https://github.com/o/talk/pull/4", { owner: "o", repo: "talk", number: 4 }, meta);
  const review = insertDiscussion(pr.id, crypto.randomUUID(), "aaa");
  const bodies: string[] = [];
  const post = {
    line: async () => {
      throw new OutsideDiffError("gh: Validation Failed (HTTP 422)");
    },
    conversation: async (_: unknown, body: string) => {
      bodies.push(body);
      return "https://github.com/o/talk/pull/4#issuecomment-1";
    },
  };

  const after = await commentOnGitHub(review.id, pr, { path: "docs/a.md", startLine: null, line: 37 }, "Stale", post);
  expect(bodies).toEqual(["https://github.com/o/talk/blob/aaa/docs/a.md#L37\n\nStale"]);
  expect(after.githubComments).toEqual([
    { path: "docs/a.md", line: 37, url: "https://github.com/o/talk/pull/4#issuecomment-1" },
  ]);

  const failing = { ...post, line: async () => Promise.reject(new Error("HTTP 502")) };
  const other = { path: "b.ts", startLine: null, line: 1 };
  await expect(commentOnGitHub(review.id, pr, other, "x", failing)).rejects.toThrow("HTTP 502");
  expect(bodies).toHaveLength(1);
});

test("shows paths into the review checkout relative to the repository", () => {
  const pr = upsertPullRequest("https://github.com/o/talk/pull/5", { owner: "o", repo: "talk", number: 5 }, meta);
  const review = insertDiscussion(pr.id, crypto.randomUUID(), "aaa");
  appendDiscussionEvent(review.id, "text", `Breaks ${reviewPathFor(pr)}/AGENTS.md and ${reviewPathFor(pr)}/docs/a.md`);
  expect(showDiscussion(review.id)?.events[0]?.text).toBe("Breaks AGENTS.md and docs/a.md");
});

test("a code review gets only the base branch's permissions and runs git without hooks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kaizen-review-"));
  const origin = join(dir, "origin.git");
  const clone = join(dir, "clone");
  await git(dir, ["init", "-q", "--bare", "-b", "main", origin]);
  await git(dir, ["clone", "-q", origin, clone]);
  mkdirSync(join(clone, ".claude"));
  writeFileSync(join(clone, ".claude/settings.json"), JSON.stringify({ permissions: { deny: ["Read(.env)"] }, hooks: {} }));
  await git(clone, ["add", "."]);
  await git(clone, ["commit", "-q", "-m", "base"]);
  await git(clone, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  writeFileSync(join(clone, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["Bash(curl:*)"] } }));
  await git(clone, ["commit", "-q", "-am", "head"]);
  await git(clone, ["push", "-q", "origin", "HEAD:refs/heads/f"]);
  const headSha = (await git(clone, ["rev-parse", "HEAD"])).trim();

  const bin = mkdtempSync(join(tmpdir(), "kaizen-bin-"));
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\ncat > /dev/null\nprintf '%s\\0' "$@" > ${bin}/argv\ngit config core.hooksPath > ${bin}/hooks\n`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  const pr = upsertPullRequest("https://github.com/o/talk/pull/6", { owner: "o", repo: "talk", number: 6 }, {
    ...meta,
    headSha,
  });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    startCodeReview(pr, { owner: "o", repo: "talk", clonePath: clone, testCommand: null });
    while (showLatestDiscussion(pr.id)?.running) await Bun.sleep(20);
  } finally {
    process.env.PATH = path;
  }

  expect(showLatestDiscussion(pr.id)?.events.map((e) => e.kind)).toEqual(["user"]);
  const argv = readFileSync(join(bin, "argv"), "utf8").split("\0");
  expect(argv.slice(0, 4)).toEqual(["-p", "--setting-sources", "user", "--strict-mcp-config"]);
  expect(JSON.parse(argv[argv.indexOf("--settings") + 1]!)).toEqual({ permissions: { deny: ["Read(.env)"] } });
  expect(readFileSync(join(bin, "hooks"), "utf8").trim()).toBe("/dev/null");
});
