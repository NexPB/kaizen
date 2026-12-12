import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { exec } from "./exec.ts";
import type { RunCommit } from "./types.ts";

// A relative core.hooksPath, such as husky's `.husky`, resolves inside each worktree, so hooks would run the PR's code.
const NO_HOOKS = "/dev/null";

/** Runs git in `cwd` with git hooks turned off. */
export function git(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  return exec(["git", "-c", `core.hooksPath=${NO_HOOKS}`, ...args], { cwd, signal });
}

/** Returns `env` plus a `GIT_CONFIG_*` entry, after any it holds, that turns off git hooks for every git run under it. */
export function withoutGitHooks(env: Record<string, string | undefined>): Record<string, string> {
  const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10) || 0;
  return {
    ...env,
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: "core.hooksPath",
    [`GIT_CONFIG_VALUE_${n}`]: NO_HOOKS,
  } as Record<string, string>;
}

/**
 * Fetches `baseRef` and returns the `permissions` object of its committed `.claude/settings.json`.
 * Returns null when that file is missing, is not JSON or has no `permissions` object.
 */
export async function basePermissions(
  cwd: string,
  baseRef: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  const ref = await fetchBase(cwd, baseRef, signal);
  try {
    const { permissions } = JSON.parse(await git(cwd, ["show", `${ref}:.claude/settings.json`], signal));
    if (typeof permissions !== "object" || permissions === null || Array.isArray(permissions)) return null;
    return permissions;
  } catch {
    return null;
  }
}

/** Fetches `baseRef` from origin and returns the ref that holds it. A failed fetch leaves the ref as it was. */
export async function fetchBase(cwd: string, baseRef: string, signal?: AbortSignal): Promise<string> {
  const ref = baseRefOf(baseRef);
  // On a failed fetch the last fetched base still holds only the base branch's content.
  await git(cwd, ["fetch", "origin", `+refs/heads/${baseRef}:${ref}`], signal).catch(() => {});
  return ref;
}

export function baseRefOf(baseRef: string): string {
  return `refs/remotes/origin/${baseRef}`;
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
 * Throws when the worktree has uncommitted changes, and `DivergedError` when it has commits that `origin/<headRef>` lacks.
 */
export async function prepareWorktree(
  clonePath: string,
  worktreePath: string,
  branch: string,
  headRef: string,
  signal?: AbortSignal,
): Promise<void> {
  await git(clonePath, ["fetch", "origin", `+refs/heads/${headRef}:refs/remotes/origin/${headRef}`], signal);

  if (!existsSync(worktreePath)) {
    await git(clonePath, ["worktree", "prune"], signal);
    await git(clonePath, ["worktree", "add", "-B", branch, worktreePath, `origin/${headRef}`], signal);
    return;
  }

  if ((await git(worktreePath, ["status", "--porcelain"], signal)).trim()) {
    throw new Error(`Worktree ${worktreePath} has uncommitted changes`);
  }
  await git(worktreePath, ["merge", "--ff-only", `origin/${headRef}`], signal).catch(() => {
    throw new DivergedError(`Worktree branch ${branch} has diverged from origin/${headRef}`);
  });
}

export class DivergedError extends Error {}

/**
 * Fetches `headRef` and checks out commit `sha` of it, detached, in a worktree of `clonePath` at `worktreePath`,
 * discarding whatever the worktree held.
 */
export async function checkoutDetached(
  clonePath: string,
  worktreePath: string,
  headRef: string,
  sha: string,
  signal?: AbortSignal,
): Promise<void> {
  await git(clonePath, ["fetch", "origin", `+refs/heads/${headRef}:refs/remotes/origin/${headRef}`], signal);
  if (!existsSync(worktreePath)) {
    await git(clonePath, ["worktree", "prune"], signal);
    await git(clonePath, ["worktree", "add", "--detach", worktreePath, sha], signal);
    return;
  }
  await git(worktreePath, ["checkout", "--detach", "--force", sha], signal);
  await git(worktreePath, ["clean", "-fd"], signal);
}

const SEEDED = new Set(["deps", "_build", "node_modules"]);

/**
 * Copies the gitignored `deps`, `_build` and `node_modules` paths of `clonePath`, at any depth, and with `envFile` its
 * `.env` files, into `worktreePath` where it lacks them. Paths the worktree already has are left alone.
 */
export async function seedIgnored(
  clonePath: string,
  worktreePath: string,
  { envFile }: { envFile: boolean },
  signal?: AbortSignal,
): Promise<void> {
  const seeded = envFile ? new Set([...SEEDED, ".env"]) : SEEDED;
  const listed = await git(
    clonePath,
    ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
    signal,
  );
  for (const entry of listed.split("\0")) {
    const path = entry.replace(/\/$/, "");
    if (!seeded.has(basename(path))) continue;
    const target = join(worktreePath, path);
    if (existsSync(target)) continue;
    await mkdir(dirname(target), { recursive: true });
    await exec(copyCommand(join(clonePath, path), target), { signal }).catch(async (e) => {
      // A partial copy left in place would pass for a full one on the next seed.
      await rm(target, { recursive: true, force: true });
      throw e;
    });
  }
}

/** Returns the `cp` command that copies the folder or file `from` to `to` on `platform`, as a copy-on-write clone where it can. */
export function copyCommand(from: string, to: string, platform: NodeJS.Platform = process.platform): string[] {
  // macOS `-c` clones through APFS clonefile and fails across volumes; GNU `--reflink=auto` clones on btrfs or XFS and
  // copies elsewhere, such as ext4; other `cp`s know neither flag.
  if (platform === "darwin") return ["cp", "-cR", from, to];
  if (platform === "linux") return ["cp", "-R", "--reflink=auto", from, to];
  return ["cp", "-R", from, to];
}

export async function headSha(cwd: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "HEAD"])).trim();
}

/** Lists the commits in `from..to`, oldest first. */
export async function listCommits(cwd: string, from: string, to: string): Promise<RunCommit[]> {
  const log = await git(cwd, ["log", "--reverse", "--format=%H%x1f%P%x1f%s", `${from}..${to}`]);
  return log
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, parents, subject] = line.split("\x1f");
      return { sha: sha!, parent: parents!.split(" ")[0]!, subject: subject ?? "" };
    });
}

/** Returns `git diff from to` in the `a/` and `b/` prefix format the diff parser reads, whatever the user's config. */
export function diffRange(cwd: string, from: string, to: string): Promise<string> {
  return git(cwd, ["diff", "--no-color", "--no-ext-diff", "-M", "--src-prefix=a/", "--dst-prefix=b/", from, to]);
}

/**
 * Lists the paths in `worktreePath` whose changes no commit holds; empty when it does not exist.
 * An untracked folder is one path, ending in `/`.
 */
export async function uncommittedPaths(worktreePath: string): Promise<string[]> {
  if (!existsSync(worktreePath)) return [];
  const entries = (await git(worktreePath, ["status", "--porcelain", "-z", "--untracked-files=normal"])).split("\0");
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (!entry) continue;
    paths.push(entry.slice(3));
    // A rename or copy is followed by an entry holding its source path.
    if (entry[0] === "R" || entry[0] === "C") i++;
  }
  return paths;
}

/** Resets the worktree's branch, index and files to `sha` and deletes untracked files. */
export async function resetWorktree(cwd: string, sha: string, signal?: AbortSignal): Promise<void> {
  await git(cwd, ["reset", "--hard", sha], signal);
  await git(cwd, ["clean", "-fd"], signal);
}

export class RemoteMovedError extends Error {}

/**
 * Pushes `sha` to the branch `headRef` on origin. Never forces.
 * Throws `RemoteMovedError` when origin's branch has commits that `sha` does not build on.
 */
export async function pushFastForward(cwd: string, sha: string, headRef: string): Promise<void> {
  const moved = new RemoteMovedError(
    `${headRef} has new commits on GitHub that this round does not build on. Nothing was pushed. ` +
      "Discard the round and send its comments again to work on top of them.",
  );
  await git(cwd, ["fetch", "origin", `+refs/heads/${headRef}:refs/remotes/origin/${headRef}`]);
  const ancestor = await git(cwd, ["merge-base", "--is-ancestor", `origin/${headRef}`, sha]).then(
    () => true,
    () => false,
  );
  if (!ancestor) throw moved;
  // The remote can still move between the fetch and the push; git then rejects the push as non-fast-forward.
  await git(cwd, ["push", "origin", `${sha}:refs/heads/${headRef}`]).catch((e: Error) => {
    throw /rejected|non-fast-forward|fetch first/.test(e.message) ? moved : e;
  });
}
