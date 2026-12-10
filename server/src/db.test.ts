import { expect, test } from "bun:test";
import {
  getPullRequestDiff,
  insertComment,
  listPullRequests,
  listViewed,
  savePullRequestDiff,
  setViewed,
  startRun,
  upsertPullRequest,
} from "./db.ts";

const ref = { owner: "o", repo: "cache", number: 1 };
const url = "https://github.com/o/cache/pull/1";
const meta = {
  title: "t",
  author: "a",
  state: "OPEN",
  isDraft: false,
  baseRef: "main",
  headRef: "feature",
  headSha: "aaa",
};

test("keeps the stored diff until the head or the base changes", () => {
  const { id } = upsertPullRequest(url, ref, meta);
  expect(getPullRequestDiff(id)).toBeNull();

  savePullRequestDiff(id, "diff at aaa");
  upsertPullRequest(url, ref, { ...meta, title: "renamed" });
  expect(getPullRequestDiff(id)).toBe("diff at aaa");
  expect(listPullRequests().find((pr) => pr.id === id)).not.toHaveProperty("diff");

  upsertPullRequest(url, ref, { ...meta, headSha: "bbb" });
  expect(getPullRequestDiff(id)).toBeNull();

  savePullRequestDiff(id, "diff at bbb");
  upsertPullRequest(url, ref, { ...meta, headSha: "bbb", baseRef: "release" });
  expect(getPullRequestDiff(id)).toBeNull();
});

test("keeps the view each change was marked viewed in", () => {
  const pr = upsertPullRequest("https://github.com/o/viewed/pull/1", { ...ref, repo: "viewed" }, meta);
  insertComment(pr, { path: "a.ts", side: "new", line: 1, startSide: null, startLine: null, body: "b" });
  const { run } = startRun(pr.id, "/nowhere")!;

  setViewed(pr.id, { path: "a.ts", digest: "pr" }, true);
  setViewed(pr.id, { path: "a.ts", digest: "round" }, true, run.id);
  expect(listViewed(pr.id)).toEqual([
    { path: "a.ts", digest: "pr", runId: null },
    { path: "a.ts", digest: "round", runId: run.id },
  ]);
});

test("links a comment to the GitHub thread it was made from", () => {
  const pr = upsertPullRequest("https://github.com/o/thread/pull/1", { ...ref, repo: "thread" }, meta);
  const line = { path: "a.ts", side: "new", line: 1, startSide: null, startLine: null, body: "b" } as const;
  expect(insertComment(pr, { ...line, githubThreadId: "PRRT_1" }).githubThreadId).toBe("PRRT_1");
  expect(insertComment(pr, line).githubThreadId).toBeNull();
});

test("keeps a whole-file comment's line null", () => {
  const pr = upsertPullRequest("https://github.com/o/file/pull/1", { ...ref, repo: "file" }, meta);
  const saved = insertComment(pr, { path: "a.ts", side: "new", line: null, startSide: null, startLine: null, body: "b" });
  expect(saved.line).toBeNull();
});
