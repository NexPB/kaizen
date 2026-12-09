import { existsSync } from "node:fs";
import { worktreePathFor } from "./agent.ts";
import { getPullRequest, getRun, listRuns, markDiscarded, markPushed } from "./db.ts";
import { headSha, pushFastForward, RemoteMovedError, resetWorktree } from "./git.ts";
import type { AgentRun, PullRequest } from "./types.ts";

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

/**
 * Pushes a round's commits to the PR's head branch on GitHub, fast-forward only,
 * and marks the round and the unpushed rounds under it as pushed.
 */
export function approveAndPush(runId: number): Promise<AgentRun> {
  return onTipRound(runId, async (run) => {
    const pr = getPullRequest(run.prId)!;
    try {
      await pushFastForward(run.worktreePath, run.endSha!, pr.headRef);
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
