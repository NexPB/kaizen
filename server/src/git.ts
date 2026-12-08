import { existsSync } from "node:fs";
import { exec } from "./exec.ts";

export function git(cwd: string, args: string[]): Promise<string> {
  return exec(["git", ...args], { cwd });
}

const REMOTE = /github\.com[:/]([^/]+)\/(.+?)(?:\.git)?\/?$/;

/** Returns whether `path` is a git clone whose `origin` points at the GitHub repo `owner/repo`. */
export async function isCloneOf(path: string, owner: string, repo: string): Promise<boolean> {
  if (!existsSync(path)) return false;
  try {
    const url = (await git(path, ["remote", "get-url", "origin"])).trim();
    const match = url.match(REMOTE);
    return match?.[1]?.toLowerCase() === owner.toLowerCase() && match[2]?.toLowerCase() === repo.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Checks out `origin/<headRef>` in a worktree of `clonePath` at `worktreePath` on `branch`.
 * An existing worktree is fast-forwarded and keeps commits that were never pushed.
 * Throws when the worktree has uncommitted changes or has diverged from the PR branch.
 */
export async function prepareWorktree(
  clonePath: string,
  worktreePath: string,
  branch: string,
  headRef: string,
): Promise<void> {
  await git(clonePath, ["fetch", "origin", `refs/heads/${headRef}:refs/remotes/origin/${headRef}`]);

  if (!existsSync(worktreePath)) {
    await git(clonePath, ["worktree", "prune"]);
    await git(clonePath, ["worktree", "add", "-B", branch, worktreePath, `origin/${headRef}`]);
    return;
  }

  if ((await git(worktreePath, ["status", "--porcelain"])).trim()) {
    throw new Error(`Worktree ${worktreePath} has uncommitted changes`);
  }
  await git(worktreePath, ["merge", "--ff-only", `origin/${headRef}`]).catch(() => {
    throw new Error(`Worktree branch ${branch} has diverged from origin/${headRef}`);
  });
}

export async function headSha(cwd: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "HEAD"])).trim();
}
