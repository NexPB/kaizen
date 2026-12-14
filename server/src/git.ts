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

/** The pull request whose head `fetchHead` fetches: GitHub's `headRefOid` for it is `headSha`. */
export type PullHead = { number: number; headSha: string };

/** Returns the ref that holds pull request `number`'s head once `fetchHead` fetched it. */
export function pullHeadRef(number: number): string {
  return `refs/kaizen/pr/${number}`;
}

// GitHub keeps `refs/pull/<n>/head` on the base repo for same-repo and fork PRs alike; a fork's branch is not on origin.
function fetchPullHead(cwd: string, number: number, signal?: AbortSignal): Promise<string> {
  return git(cwd, ["fetch", "origin", `+refs/pull/${number}/head:${pullHeadRef(number)}`], signal);
}

/**
 * Fetches the PR's head from origin's `refs/pull/<number>/head` into `pullHeadRef(number)` and returns that ref.
 * Throws when the fetched commit is not `headSha`.
 */
export async function fetchHead(cwd: string, pr: PullHead, signal?: AbortSignal): Promise<string> {
  await fetchPullHead(cwd, pr.number, signal);
  const ref = pullHeadRef(pr.number);
  const sha = (await git(cwd, ["rev-parse", ref], signal)).trim();
  if (sha !== pr.headSha) {
    throw new Error(
      `GitHub's head of pull request #${pr.number} is ${sha.slice(0, 7)}, not ${pr.headSha.slice(0, 7)} as Kaizen ` +
        "last fetched it. Reload the page, then try again.",
    );
  }
  return ref;
}

/**
 * Checks out the PR's head in a worktree of `clonePath` at `worktreePath` on `branch`.
 * An existing worktree is fast-forwarded and keeps commits that were never pushed.
 * Throws when the worktree has uncommitted changes, and `DivergedError` when it has commits that the head lacks.
 */
export async function prepareWorktree(
  clonePath: string,
  worktreePath: string,
  branch: string,
  pr: PullHead,
  signal?: AbortSignal,
): Promise<void> {
  const head = await fetchHead(clonePath, pr, signal);

  if (!existsSync(worktreePath)) {
    await git(clonePath, ["worktree", "prune"], signal);
    await git(clonePath, ["worktree", "add", "-B", branch, worktreePath, head], signal);
    return;
  }

  if ((await git(worktreePath, ["status", "--porcelain"], signal)).trim()) {
    throw new Error(`Worktree ${worktreePath} has uncommitted changes`);
  }
  await git(worktreePath, ["merge", "--ff-only", head], signal).catch(() => {
    throw new DivergedError(`Worktree branch ${branch} has diverged from the head of pull request #${pr.number}`);
  });
}

export class DivergedError extends Error {}

/**
 * Fetches the PR's head and checks it out, detached, in a worktree of `clonePath` at `worktreePath`,
 * discarding whatever the worktree held.
 */
export async function checkoutDetached(
  clonePath: string,
  worktreePath: string,
  pr: PullHead,
  signal?: AbortSignal,
): Promise<void> {
  await fetchHead(clonePath, pr, signal);
  if (!existsSync(worktreePath)) {
    await git(clonePath, ["worktree", "prune"], signal);
    await git(clonePath, ["worktree", "add", "--detach", worktreePath, pr.headSha], signal);
    return;
  }
  await git(worktreePath, ["checkout", "--detach", "--force", pr.headSha], signal);
  await git(worktreePath, ["clean", "-fd"], signal);
}

const SEEDED = new Set(["deps", "_build", "node_modules"]);

/**
 * Copies the gitignored `deps`, `_build` and `node_modules` paths of `clonePath`, at any depth, and with `envFile` its
 * `.env` files, into `worktreePath` where it lacks them. Paths the worktree already has are left alone, except those
 * named in `refresh`, which are replaced with the clone's copy.
 */
export async function seedIgnored(
  clonePath: string,
  worktreePath: string,
  { envFile, refresh = [] }: { envFile: boolean; refresh?: string[] },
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
    if (existsSync(target)) {
      if (!refresh.includes(basename(path))) continue;
      await rm(target, { recursive: true, force: true });
    }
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

/** Returns the absolute path of the git directory that `cwd`, a clone or one of its worktrees, shares. */
export async function gitCommonDir(cwd: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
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

/** A hunk of `git diff -U0`: `count` lines from `start` became `newCount` lines from `newStart`. */
export type LineHunk = { start: number; count: number; newStart: number; newCount: number };

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;

/**
 * Where `line` is once `hunks` are applied: an unchanged line's new number, a changed line's replacement at the same
 * offset (the last one when fewer replace it), or the line above a removed block (1 at the top).
 */
export function moveLine(hunks: LineHunk[], line: number): number {
  let shift = 0;
  for (const h of hunks) {
    // A hunk that only adds lines (`count` 0) adds them under line `start`.
    const end = h.count === 0 ? h.start : h.start + h.count - 1;
    if (line > end) {
      shift += h.newCount - h.count;
      continue;
    }
    if (h.count === 0 || line < h.start) break;
    return h.newCount > 0 ? h.newStart + Math.min(line - h.start, h.newCount - 1) : Math.max(h.newStart, 1);
  }
  return line + shift;
}

/**
 * The hunks that change `path` from commit `from` to commit `to`, for `moveLine`; null when `to` no longer has `path`.
 * Throws when the clone lacks either commit.
 */
export async function lineHunks(cwd: string, from: string, to: string, path: string): Promise<LineHunk[] | null> {
  const diff = await git(cwd, ["diff", "-U0", "--no-color", "--no-ext-diff", from, to, "--", path]);
  if (/^deleted file mode/m.test(diff)) return null;
  return [...diff.matchAll(HUNK)].map(([, start, count, newStart, newCount]) => ({
    start: Number(start),
    count: count === undefined ? 1 : Number(count),
    newStart: Number(newStart),
    newCount: newCount === undefined ? 1 : Number(newCount),
  }));
}

/** Fetches commits `shas` from origin by their full SHAs. */
export async function fetchCommits(cwd: string, shas: string[]): Promise<void> {
  await git(cwd, ["fetch", "--no-tags", "--no-write-fetch-head", "origin", ...shas]);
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

/** Where `pushFastForward` pushes: branch `headRef` of `remote`, `origin` or the URL of the fork that holds it. */
export type PushTarget = { number: number; headRef: string; remote: string };

// What `gh auth setup-git` writes, so a push to a fork's URL signs in as the `gh` user, whatever origin uses.
const GH_CREDENTIALS = [
  "-c", "credential.https://github.com.helper=",
  "-c", "credential.https://github.com.helper=!gh auth git-credential",
];

/**
 * Pushes `sha` to the PR's head branch. Never forces.
 * Throws `RemoteMovedError` when the PR's head on GitHub has commits that `sha` does not build on.
 */
export async function pushFastForward(cwd: string, sha: string, { number, headRef, remote }: PushTarget): Promise<void> {
  const moved = new RemoteMovedError(
    `${headRef} has new commits on GitHub that this round does not build on. Nothing was pushed. ` +
      "Discard the round and send its comments again to work on top of them.",
  );
  await fetchPullHead(cwd, number);
  const ancestor = await git(cwd, ["merge-base", "--is-ancestor", pullHeadRef(number), sha]).then(
    () => true,
    () => false,
  );
  if (!ancestor) throw moved;
  // The branch can still move between the fetch and the push, and `refs/pull/<n>/head` can lag behind it;
  // git then rejects the push as non-fast-forward.
  const credentials = remote === "origin" ? [] : GH_CREDENTIALS;
  await git(cwd, [...credentials, "push", remote, `${sha}:refs/heads/${headRef}`]).catch((e: Error) => {
    throw /rejected|non-fast-forward|fetch first/.test(e.message) ? moved : e;
  });
}
