import { expect, test } from "bun:test";
import {
  appendDiscussionEvent,
  db,
  editComment,
  finishRun,
  getPullRequest,
  getPullRequestBody,
  getPullRequestDiff,
  insertComment,
  insertDiscussion,
  listPullRequests,
  listUnseenDiscussions,
  listUnsentComments,
  listViewed,
  listWaitingRounds,
  markDiscarded,
  markDiscussionSeen,
  markPushed,
  PULL_REQUEST_PAGE_SIZE,
  pullRequestIdsByUrl,
  savePullRequestDiff,
  setPullRequestArchived,
  setViewed,
  setRunStartSha,
  startRun,
  STOPPED,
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
  isCrossRepository: false,
  headRepo: "o/r",
  maintainerCanModify: false,
  body: "",
};

test("keeps the stored diff until the head or the base changes", () => {
  const { id } = upsertPullRequest(url, ref, meta);
  expect(getPullRequestDiff(id)).toBeNull();

  savePullRequestDiff(id, "diff at aaa");
  upsertPullRequest(url, ref, { ...meta, title: "renamed" });
  expect(getPullRequestDiff(id)).toBe("diff at aaa");
  expect(listPullRequests(false, 1).prs.find((pr) => pr.id === id)).not.toHaveProperty("diff");

  upsertPullRequest(url, ref, { ...meta, headSha: "bbb" });
  expect(getPullRequestDiff(id)).toBeNull();

  savePullRequestDiff(id, "diff at bbb");
  upsertPullRequest(url, ref, { ...meta, headSha: "bbb", baseRef: "release" });
  expect(getPullRequestDiff(id)).toBeNull();
});

test("serves the description from the last fetch, apart from the PR list", () => {
  const { id } = upsertPullRequest(url, ref, { ...meta, body: "## Why\n\nIt was slow." });
  expect(getPullRequestBody(id)).toBe("## Why\n\nIt was slow.");
  expect(listPullRequests(false, 1).prs.find((pr) => pr.id === id)).not.toHaveProperty("body");

  upsertPullRequest(url, ref, meta);
  expect(getPullRequestBody(id)).toBe("");
});

test("stores whether the PR comes from a fork, the fork, and whether its maintainers can push to it", () => {
  const forkUrl = "https://github.com/o/cache/pull/2";
  const { id } = upsertPullRequest(forkUrl, { ...ref, number: 2 }, meta);
  expect(getPullRequest(id)).toMatchObject({ isCrossRepository: false, headRepo: "o/r", maintainerCanModify: false });

  const fork = { ...meta, isCrossRepository: true, headRepo: "f/r", maintainerCanModify: true };
  upsertPullRequest(forkUrl, { ...ref, number: 2 }, fork);
  expect(getPullRequest(id)).toMatchObject({ isCrossRepository: true, headRepo: "f/r", maintainerCanModify: true });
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

test("edits a comment until it is sent", () => {
  const pr = upsertPullRequest("https://github.com/o/edit/pull/1", { ...ref, repo: "edit" }, meta);
  const saved = insertComment(pr, { path: "a.ts", side: "new", line: 1, startSide: null, startLine: null, body: "b" });
  expect(editComment(saved.id, "shorter")).toMatchObject({ id: saved.id, body: "shorter", line: 1, runId: null });
  startRun(pr.id, "/nowhere");
  expect(editComment(saved.id, "after")).toBeNull();
  expect(editComment(-1, "none")).toBeNull();
});

test("keeps a whole-file comment's line null", () => {
  const pr = upsertPullRequest("https://github.com/o/file/pull/1", { ...ref, repo: "file" }, meta);
  const saved = insertComment(pr, { path: "a.ts", side: "new", line: null, startSide: null, startLine: null, body: "b" });
  expect(saved.line).toBeNull();
});

test("lists active and archived PRs apart, a page at a time, and keeps when a PR was archived", () => {
  const ids = Array.from({ length: PULL_REQUEST_PAGE_SIZE + 1 }, (_, i) => {
    const url = `https://github.com/o/archive/pull/${i + 1}`;
    return upsertPullRequest(url, { ...ref, repo: "archive", number: i + 1 }, meta).id;
  });
  const before = listPullRequests(false, 1);

  const archived = setPullRequestArchived(ids[0]!, true)!;
  expect(archived.archivedAt).not.toBeNull();
  expect(setPullRequestArchived(ids[0]!, true)!.archivedAt).toBe(archived.archivedAt);

  const active = listPullRequests(false, 1);
  expect(active).toMatchObject({ active: before.active - 1, archived: before.archived + 1, page: 1 });
  expect(active.prs).toHaveLength(PULL_REQUEST_PAGE_SIZE);
  expect(listPullRequests(false, 2).prs.map((pr) => pr.id)).not.toContain(ids[0]);
  expect(listPullRequests(true, 1).prs.map((pr) => pr.id)).toContain(ids[0]);

  expect(setPullRequestArchived(ids[0]!, false)!.archivedAt).toBeNull();
  expect(listPullRequests(true, 1).prs.map((pr) => pr.id)).not.toContain(ids[0]);
  expect(setPullRequestArchived(-1, true)).toBeNull();
});

test("finds the Kaizen id of each opened PR URL", () => {
  const opened = upsertPullRequest("https://github.com/o/ids/pull/1", { ...ref, repo: "ids" }, meta);
  const ids = pullRequestIdsByUrl([opened.url, "https://github.com/o/ids/pull/2"]);
  expect([...ids]).toEqual([[opened.url, opened.id]]);
  expect(pullRequestIdsByUrl([]).size).toBe(0);
});

test("lists only the PRs of one workspace, where the login owns the personal repos", () => {
  const mine = upsertPullRequest("https://github.com/Me/side/pull/1", { owner: "Me", repo: "side", number: 1 }, meta);
  const work = upsertPullRequest("https://github.com/corp/side/pull/1", { owner: "corp", repo: "side", number: 1 }, meta);
  const ids = (workspace: "work" | "personal") =>
    listPullRequests(false, 1, "repo:side", { workspace, login: "me" }).prs.map((pr) => pr.id);
  expect(ids("personal")).toEqual([mine.id]);
  expect(ids("work")).toEqual([work.id]);
});

test("lists the last round of each open, active PR when it waits for the reviewer", () => {
  const round = (repo: string, end: { status: "succeeded" | "failed"; endSha: string | null; error?: string }) => {
    const pr = upsertPullRequest(`https://github.com/w/${repo}/pull/1`, { owner: "w", repo, number: 1 }, meta);
    insertComment(pr, { path: "a.ts", side: "new", line: 1, startSide: null, startLine: null, body: "b" });
    const { run } = startRun(pr.id, "/nowhere")!;
    setRunStartSha(run.id, "s");
    finishRun(run.id, { status: end.status, endSha: end.endSha, result: null, error: end.error ?? null });
    return { pr, run };
  };
  const committed = round("committed", { status: "succeeded", endSha: "e" });
  const broke = round("broke", { status: "failed", endSha: null, error: "mise failed" });
  const stoppedWithCommits = round("stopped-commits", { status: "failed", endSha: "e", error: STOPPED });
  round("stopped", { status: "failed", endSha: "s", error: STOPPED });
  round("nothing", { status: "succeeded", endSha: "s" });
  markPushed(round("pushed", { status: "succeeded", endSha: "e" }).run.id);
  markDiscarded(round("discarded", { status: "succeeded", endSha: "e" }).run.id);
  setPullRequestArchived(round("archived", { status: "succeeded", endSha: "e" }).pr.id, true);
  const merged = round("merged", { status: "succeeded", endSha: "e" });
  upsertPullRequest(merged.pr.url, merged.pr, { ...meta, state: "MERGED" });

  const waiting = listWaitingRounds({ workspace: "work", login: "me" }).filter((w) => w.pr.owner === "w");
  expect(waiting.map((w) => [w.pr.repo, w.status, w.hasCommits])).toEqual([
    ["committed", "succeeded", true],
    ["broke", "failed", false],
    ["stopped-commits", "failed", true],
  ]);
  expect(waiting[1]).toMatchObject({ runId: broke.run.id, error: "mise failed" });
  expect(listWaitingRounds({ workspace: "personal", login: "w" }).map((w) => w.runId)).toEqual([
    committed.run.id,
    broke.run.id,
    stoppedWithCommits.run.id,
  ]);
});

test("lists the PRs with comments not sent yet, and those whose latest discussion has a reply the reviewer has not seen", () => {
  const open = (repo: string) => upsertPullRequest(`https://github.com/u/${repo}/pull/1`, { owner: "u", repo, number: 1 }, meta);
  const comment = { path: "a.ts", side: "new", line: 1, startSide: null, startLine: null, body: "b" } as const;
  const unsent = open("unsent");
  insertComment(unsent, comment);
  insertComment(unsent, comment);
  const sent = open("sent");
  insertComment(sent, comment);
  startRun(sent.id, "/nowhere");
  const archived = open("archived-unsent");
  insertComment(archived, comment);
  setPullRequestArchived(archived.id, true);

  const asked = insertDiscussion(open("asked").id, "s1", "h");
  appendDiscussionEvent(asked.id, "user", "/code-review 1");
  const replied = insertDiscussion(open("replied").id, "s2", "h");
  appendDiscussionEvent(replied.id, "user", "/code-review 1");
  appendDiscussionEvent(replied.id, "text", "1 finding");
  const seen = insertDiscussion(open("seen").id, "s3", "h");
  appendDiscussionEvent(seen.id, "text", "1 finding");
  markDiscussionSeen(seen.id);
  const older = insertDiscussion(open("newer").id, "s4", "h");
  appendDiscussionEvent(older.id, "text", "old review");
  insertDiscussion(older.prId, "s5", "h");

  const scope = { workspace: "personal", login: "u" } as const;
  expect(listUnsentComments(scope).map((u) => [u.pr.repo, u.count])).toEqual([["unsent", 2]]);
  expect(listUnseenDiscussions(scope).map((d) => [d.pr.repo, d.discussionId])).toEqual([["replied", replied.id]]);
  expect(listUnsentComments({ workspace: "work", login: "u" }).filter((u) => u.pr.owner === "u")).toEqual([]);

  db.run("UPDATE discussions SET seen_at = datetime('now', '-1 minute') WHERE id = ?", [seen.id]);
  expect(listUnseenDiscussions(scope).map((d) => d.pr.repo)).toEqual(["replied", "seen"]);
});

