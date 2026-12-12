import { existsSync } from "node:fs";
import { worktreePathFor } from "./agent.ts";
import {
  getComment,
  getPullRequest,
  getReply,
  getRun,
  listRuns,
  markDiscarded,
  markPushed,
  recordGitHubReply,
} from "./db.ts";
import { headSha, pushFastForward, RemoteMovedError, resetWorktree } from "./git.ts";
import { postThreadReply } from "./github.ts";
import type { AgentRun, CommentReply, PullRequest } from "./types.ts";

/** `status` is the HTTP status that fits the refusal. */
export class ReviewError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const busy = new Set<number>();

/** Returns whether a push or discard is in progress on the PR's worktree. */
export function isReviewing(prId: number): boolean {
  return busy.has(prId);
}

/** Why Kaizen refuses to push a round to the PR's head branch; null when it can push. */
export function pushRefusal(pr: PullRequest): string | null {
  if (pr.isCrossRepository === null) {
    return "Kaizen does not know yet whether this pull request comes from a fork. Reload the page.";
  }
  if (!pr.isCrossRepository) return null;
  if (!pr.headRepo) return "The fork this pull request comes from was deleted, so Kaizen cannot push to it";
  if (!pr.maintainerCanModify) {
    return "The author did not allow edits from maintainers, so Kaizen cannot push to their fork";
  }
  return null;
}

/**
 * Pushes a round's commits to the PR's head branch on GitHub, fast-forward only,
 * and marks the round and the unpushed rounds under it as pushed.
 * A fork PR's branch is pushed to the fork, never to origin.
 */
export function approveAndPush(runId: number): Promise<AgentRun> {
  return onTipRound(runId, async (run) => {
    const pr = getPullRequest(run.prId)!;
    const refusal = pushRefusal(pr);
    if (refusal) throw new ReviewError(refusal, 409);
    const remote = pr.isCrossRepository ? `https://github.com/${pr.headRepo}.git` : "origin";
    try {
      await pushFastForward(run.worktreePath, run.endSha!, { number: pr.number, headRef: pr.headRef, remote });
    } catch (e) {
      throw e instanceof RemoteMovedError ? new ReviewError(e.message, 409) : e;
    }
    markPushed(run.id);
  });
}

/** Resets the worktree to where the round started and returns the round's comments to pending. */
export function discard(runId: number): Promise<AgentRun> {
  return onTipRound(runId, async (run) => {
    await resetWorktree(run.worktreePath, run.startSha!);
    markDiscarded(run.id);
  });
}

/** Removes the changes no commit holds from the PR's worktree, untracked files included; its commits and ignored files stay. */
export async function discardUncommitted(pr: PullRequest): Promise<void> {
  if (busy.has(pr.id)) throw new ReviewError("Another push or discard is in progress", 409);
  busy.add(pr.id);
  try {
    if (listRuns(pr.id).some((r) => r.status === "running")) {
      throw new ReviewError("An agent is working on this pull request; wait for it to finish", 409);
    }
    const worktree = worktreePathFor(pr);
    if (existsSync(worktree)) await resetWorktree(worktree, "HEAD");
  } finally {
    busy.delete(pr.id);
  }
}

const posting = new Set<string>();

/**
 * Posts `body` to the GitHub thread that comment `commentId` was made from, as the reply to what run `runId` did with it.
 * Refuses a reply that names commits until the round is pushed, because the thread's author cannot see them before.
 */
export async function replyOnGitHub(
  runId: number,
  commentId: number,
  body: string,
  post: typeof postThreadReply = postThreadReply,
): Promise<CommentReply> {
  const run = getRun(runId);
  const reply = getReply(runId, commentId);
  const threadId = getComment(commentId)?.githubThreadId;
  if (!run || !reply) throw new ReviewError("The agent did not report on that comment in that round", 404);
  if (!threadId) throw new ReviewError("The comment was not made from a GitHub thread", 409);
  if (reply.githubReplyUrl) throw new ReviewError("The reply is already on GitHub", 409);
  if (run.outcome === "discarded") throw new ReviewError("The round was discarded", 409);
  if (reply.action === "changed" && run.outcome !== "pushed") {
    throw new ReviewError("Push the round first: the thread's author cannot see its commits yet", 409);
  }
  const key = `${runId}:${commentId}`;
  if (posting.has(key)) throw new ReviewError("The reply is being posted", 409);
  posting.add(key);
  try {
    recordGitHubReply(runId, commentId, await post(threadId, body));
  } finally {
    posting.delete(key);
  }
  return getReply(runId, commentId)!;
}

/** Runs `action` on an unreviewed round whose last commit is the worktree's HEAD, one action per PR at a time. */
async function onTipRound(runId: number, action: (run: AgentRun) => Promise<void>): Promise<AgentRun> {
  const run = getRun(runId);
  if (!run) throw new ReviewError("Run not found", 404);
  if (busy.has(run.prId)) throw new ReviewError("Another push or discard is in progress", 409);
  busy.add(run.prId);
  try {
    if (listRuns(run.prId).some((r) => r.status === "running")) {
      throw new ReviewError("An agent is working on this pull request; wait for it to finish", 409);
    }
    if (!run.startSha || !run.endSha || run.startSha === run.endSha) {
      throw new ReviewError("This round has no commits", 409);
    }
    if (run.outcome) throw new ReviewError(`This round was already ${run.outcome}`, 409);
    if ((await headSha(run.worktreePath)) !== run.endSha) {
      throw new ReviewError("A later round's commits build on this one. Push or discard the latest round first.", 409);
    }
    await action(run);
    return getRun(run.id)!;
  } finally {
    busy.delete(run.prId);
  }
}
