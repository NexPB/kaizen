import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  finishRun,
  getRun,
  insertComment,
  listCommentRuns,
  listComments,
  listReplies,
  markPushed,
  recordReplies,
  setRunStartSha,
  startRun,
  upsertPullRequest,
} from "./db.ts";
import { worktreePathFor } from "./agent.ts";
import { git, headSha, uncommittedPaths } from "./git.ts";
import { approveAndPush, discard, discardUncommitted, replyOnGitHub, ReviewError } from "./review.ts";
import type { CommentReply } from "./types.ts";

Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
});

let nextNumber = 1;

async function commit(cwd: string, file: string, message: string): Promise<string> {
  await Bun.write(join(cwd, file), `${message}\n`);
  await git(cwd, ["add", file]);
  await git(cwd, ["commit", "-m", message]);
  return headSha(cwd);
}

/** A bare origin with branch `feat`, a clone, and a worktree on `kaizen/pr-<n>` holding two finished rounds. */
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kaizen-review-"));
  const origin = join(dir, "origin.git");
  const clone = join(dir, "clone");
  const wt = join(dir, "wt");
  await git(dir, ["init", "-q", "--bare", "-b", "main", origin]);
  await git(dir, ["clone", "-q", origin, clone]);
  await commit(clone, "a.txt", "base");
  await git(clone, ["push", "-q", "origin", "HEAD:refs/heads/feat"]);
  await git(clone, ["fetch", "-q", "origin"]);

  const number = nextNumber++;
  const pr = upsertPullRequest(
    `https://github.com/o/r/pull/${number}`,
    { owner: "o", repo: "r", number },
    { title: "t", author: "a", state: "OPEN", isDraft: false, baseRef: "main", headRef: "feat", headSha: "" },
  );
  await git(clone, ["worktree", "add", "-q", "-B", `kaizen/pr-${number}`, wt, "origin/feat"]);

  async function round(file: string) {
    insertComment(pr, { path: file, side: "new", line: 1, startSide: null, startLine: null, body: `fix ${file}` });
    const { run } = startRun(pr.id, wt)!;
    const start = await headSha(wt);
    setRunStartSha(run.id, start);
    const end = await commit(wt, file, `agent ${file}`);
    finishRun(run.id, { status: "succeeded", endSha: end, result: null, error: null });
    return { id: run.id, start, end };
  }

  return { pr, origin, clone, wt, round1: await round("b.txt"), round2: await round("c.txt") };
}

async function remoteFeat(origin: string): Promise<string> {
  return (await git(origin, ["rev-parse", "refs/heads/feat"])).trim();
}

async function refusal(promise: Promise<unknown>): Promise<ReviewError> {
  const e = await promise.then(() => null, (e: unknown) => e);
  expect(e).toBeInstanceOf(ReviewError);
  return e as ReviewError;
}

test("pushing the latest round fast-forwards the PR branch and marks the rounds under it pushed", async () => {
  const { origin, round1, round2 } = await setup();

  const pushed = await approveAndPush(round2.id);

  expect(await remoteFeat(origin)).toBe(round2.end);
  expect(pushed.outcome).toBe("pushed");
  expect(getRun(round1.id)!.outcome).toBe("pushed");
});

test("a round that a later round builds on cannot be pushed or discarded on its own", async () => {
  const { origin, round1 } = await setup();
  const before = await remoteFeat(origin);

  expect((await refusal(approveAndPush(round1.id))).message).toContain("Push or discard the latest round first");
  expect((await refusal(discard(round1.id))).status).toBe(409);
  expect(await remoteFeat(origin)).toBe(before);
});

test("pushing refuses when the PR branch moved on the remote", async () => {
  const { origin, clone, round2 } = await setup();
  await git(clone, ["checkout", "-q", "-B", "other", "origin/feat"]);
  const theirs = await commit(clone, "d.txt", "someone else");
  await git(clone, ["push", "-q", "origin", "HEAD:refs/heads/feat"]);

  const e = await refusal(approveAndPush(round2.id));

  expect(e.status).toBe(409);
  expect(e.message).toContain("feat has new commits on GitHub");
  expect(await remoteFeat(origin)).toBe(theirs);
  expect(getRun(round2.id)!.outcome).toBeNull();
});

test("pushing refuses when the PR branch was force-pushed on the remote", async () => {
  const { origin, clone, round2 } = await setup();
  await git(clone, ["checkout", "-q", "--orphan", "rewritten"]);
  const theirs = await commit(clone, "e.txt", "rewritten history");
  await git(clone, ["push", "-q", "--force", "origin", "HEAD:refs/heads/feat"]);

  const e = await refusal(approveAndPush(round2.id));

  expect(e.status).toBe(409);
  expect(await remoteFeat(origin)).toBe(theirs);
});

test("discarding resets the worktree to the round's start and returns its comments to pending", async () => {
  const { pr, wt, round1, round2 } = await setup();

  const discarded = await discard(round2.id);

  expect(discarded.outcome).toBe("discarded");
  expect(await headSha(wt)).toBe(round2.start);
  expect(round2.start).toBe(round1.end);
  const comments = listComments(pr.id);
  expect(comments.find((c) => c.path === "c.txt")!.runId).toBeNull();
  expect(comments.find((c) => c.path === "b.txt")!.runId).toBe(round1.id);
  expect((await refusal(discard(round2.id))).message).toBe("This round was already discarded");
});

test("a comment keeps every run it was sent to after a discard and a re-send", async () => {
  const { pr, wt, round2 } = await setup();
  await discard(round2.id);
  const comment = listComments(pr.id).find((c) => c.path === "c.txt")!;

  const { run: resent } = startRun(pr.id, wt)!;

  expect(listCommentRuns(comment.id)).toEqual([round2.id, resent.id]);
});

test("a run's replies are kept on the attempt they describe", async () => {
  const { pr, round1, round2 } = await setup();
  const [b, c] = listComments(pr.id);
  recordReplies(round2.id, [
    { commentId: c!.id, action: "changed", reason: "Done.", commits: [round2.end] },
    { commentId: b!.id, action: "declined", reason: "Not in this run.", commits: [] },
  ]);

  expect(listReplies(round2.id)).toEqual([
    { commentId: c!.id, action: "changed", reason: "Done.", commits: [round2.end], githubReplyUrl: null },
  ]);
  expect(listReplies(round1.id)).toEqual([]);
});

test("a comment carries the reply of the run it is in, and none once that run is discarded", async () => {
  const { pr, round2 } = await setup();
  const [, c] = listComments(pr.id);
  recordReplies(round2.id, [{ commentId: c!.id, action: "no_change", reason: "Fine.", commits: [] }]);

  const reply: CommentReply = { commentId: c!.id, action: "no_change", reason: "Fine.", commits: [], githubReplyUrl: null };
  expect(listComments(pr.id).map((x) => x.reply)).toEqual([null, reply]);
  await discard(round2.id);
  expect(listComments(pr.id).map((x) => x.reply)).toEqual([null, null]);
});

test("posts a reply to a GitHub thread once, and a changed one only after the push", async () => {
  const number = nextNumber++;
  const pr = upsertPullRequest(
    `https://github.com/o/r/pull/${number}`,
    { owner: "o", repo: "r", number },
    { title: "t", author: "a", state: "OPEN", isDraft: false, baseRef: "main", headRef: "feat", headSha: "h" },
  );
  const line = { path: "a.ts", side: "new", line: 1, startSide: null, startLine: null, body: "b" } as const;
  const fixed = insertComment(pr, { ...line, githubThreadId: "PRRT_fixed" });
  const kept = insertComment(pr, { ...line, githubThreadId: "PRRT_kept" });
  const own = insertComment(pr, line);
  const { run } = startRun(pr.id, "/nowhere")!;
  setRunStartSha(run.id, "s");
  finishRun(run.id, { status: "succeeded", endSha: "e", result: null, error: null });
  recordReplies(run.id, [
    { commentId: fixed.id, action: "changed", reason: "Done.", commits: ["e"] },
    { commentId: kept.id, action: "declined", reason: "No.", commits: [] },
    { commentId: own.id, action: "no_change", reason: "Fine.", commits: [] },
  ]);
  const posted: [string, string][] = [];
  const post = async (thread: string, body: string) => {
    posted.push([thread, body]);
    return `https://github.com/r#${thread}`;
  };

  expect((await refusal(replyOnGitHub(run.id, fixed.id, "Fixed", post))).message).toStartWith("Push the round first");
  expect((await refusal(replyOnGitHub(run.id, own.id, "Fine", post))).status).toBe(409);
  expect((await replyOnGitHub(run.id, kept.id, "No", post)).githubReplyUrl).toBe("https://github.com/r#PRRT_kept");
  markPushed(run.id);
  await replyOnGitHub(run.id, fixed.id, "Fixed", post);
  expect((await refusal(replyOnGitHub(run.id, fixed.id, "Again", post))).status).toBe(409);

  expect(posted).toEqual([["PRRT_kept", "No"], ["PRRT_fixed", "Fixed"]]);
  expect(listReplies(run.id).map((r) => r.githubReplyUrl)).toEqual([
    "https://github.com/r#PRRT_fixed",
    "https://github.com/r#PRRT_kept",
    null,
  ]);
});

test("discarding uncommitted changes clears edits and untracked files, and keeps commits and ignored files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kaizen-dirty-"));
  const origin = join(dir, "origin.git");
  const clone = join(dir, "clone");
  await git(dir, ["init", "-q", "--bare", "-b", "main", origin]);
  await git(dir, ["clone", "-q", origin, clone]);
  writeFileSync(join(clone, ".gitignore"), "node_modules/\n");
  await git(clone, ["add", ".gitignore"]);
  await commit(clone, "a.txt", "base");
  await git(clone, ["push", "-q", "origin", "HEAD:refs/heads/feat"]);
  const number = nextNumber++;
  const pr = upsertPullRequest(
    `https://github.com/o/r/pull/${number}`,
    { owner: "o", repo: "r", number },
    { title: "t", author: "a", state: "OPEN", isDraft: false, baseRef: "main", headRef: "feat", headSha: "" },
  );
  const wt = worktreePathFor(pr);
  await git(clone, ["worktree", "add", "-q", "-B", `kaizen/pr-${number}`, wt, "origin/feat"]);
  const head = await commit(wt, "b.txt", "agent");
  writeFileSync(join(wt, "a.txt"), "edited\n");
  await git(wt, ["mv", "b.txt", "d.txt"]);
  mkdirSync(join(wt, "new"));
  writeFileSync(join(wt, "new/c.txt"), "new\n");
  writeFileSync(join(wt, "new/e.txt"), "new\n");
  mkdirSync(join(wt, "node_modules"));
  writeFileSync(join(wt, "node_modules/dep"), "dep\n");

  expect((await uncommittedPaths(wt)).sort()).toEqual(["a.txt", "d.txt", "new/"]);

  insertComment(pr, { path: "a.txt", side: "new", line: 1, startSide: null, startLine: null, body: "fix" });
  const { run } = startRun(pr.id, wt)!;
  expect((await refusal(discardUncommitted(pr))).status).toBe(409);
  finishRun(run.id, { status: "failed", endSha: head, result: null, error: "stopped" });

  await discardUncommitted(pr);

  expect(await uncommittedPaths(wt)).toEqual([]);
  expect(await headSha(wt)).toBe(head);
  expect(existsSync(join(wt, "node_modules/dep"))).toBe(true);
});
