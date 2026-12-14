import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "./exec.ts";
import {
  basePermissions,
  checkoutDetached,
  copyCommand,
  git,
  headSha,
  lineHunks,
  listCommits,
  moveLine,
  prepareWorktree,
  seedIgnored,
  withoutGitHooks,
} from "./git.ts";

Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
});

/** A clone with ignored deps, builds, a cache and a `.env`, and a worktree of it that has its own `node_modules`. */
async function cloneWithIgnored() {
  const dir = mkdtempSync(join(tmpdir(), "kaizen-git-"));
  const clone = join(dir, "clone");
  const wt = join(dir, "wt");
  mkdirSync(join(clone, "phx/deps/jason"), { recursive: true });
  mkdirSync(join(clone, "phx/_build/dev"), { recursive: true });
  mkdirSync(join(clone, "phx/tmp"), { recursive: true });
  mkdirSync(join(clone, "node_modules"), { recursive: true });
  writeFileSync(join(clone, ".gitignore"), "deps/\n_build/\ntmp/\nnode_modules/\n.env\n");
  writeFileSync(join(clone, "phx/deps/jason/mix.exs"), "jason");
  writeFileSync(join(clone, "phx/_build/dev/app"), "built");
  writeFileSync(join(clone, "phx/tmp/cache"), "cache");
  writeFileSync(join(clone, "phx/.env"), "SECRET=1");
  writeFileSync(join(clone, "node_modules/clone"), "clone");
  await git(dir, ["init", "-q", "-b", "main", clone]);
  await git(clone, ["add", "."]);
  await git(clone, ["commit", "-q", "-m", "base"]);
  await git(clone, ["worktree", "add", "-q", wt]);
  mkdirSync(join(wt, "node_modules"));
  writeFileSync(join(wt, "node_modules/own"), "own");
  return { clone, wt };
}

test("a worktree gets the clone's ignored deps and builds, and keeps what it already has", async () => {
  const { clone, wt } = await cloneWithIgnored();

  await seedIgnored(clone, wt, { envFile: false });

  expect(readFileSync(join(wt, "phx/deps/jason/mix.exs"), "utf8")).toBe("jason");
  expect(readFileSync(join(wt, "phx/_build/dev/app"), "utf8")).toBe("built");
  expect(existsSync(join(wt, "phx/.env"))).toBe(false);
  expect(existsSync(join(wt, "phx/tmp"))).toBe(false);
  expect(existsSync(join(wt, "node_modules/own"))).toBe(true);
  expect(existsSync(join(wt, "node_modules/clone"))).toBe(false);
  expect((await git(wt, ["status", "--porcelain"])).trim()).toBe("");
});

test("a worktree gets the clone's ignored .env files only when asked", async () => {
  const { clone, wt } = await cloneWithIgnored();

  await seedIgnored(clone, wt, { envFile: true });

  expect(readFileSync(join(wt, "phx/.env"), "utf8")).toBe("SECRET=1");
  expect(readFileSync(join(wt, "phx/deps/jason/mix.exs"), "utf8")).toBe("jason");
  expect(existsSync(join(wt, "node_modules/clone"))).toBe(false);
});

test("a worktree's paths named to refresh are replaced with the clone's, and the rest are kept", async () => {
  const { clone, wt } = await cloneWithIgnored();
  mkdirSync(join(wt, "phx/deps/jason"), { recursive: true });
  writeFileSync(join(wt, "phx/deps/jason/mix.exs"), "stale");
  mkdirSync(join(wt, "phx/_build/dev"), { recursive: true });
  writeFileSync(join(wt, "phx/_build/dev/app"), "own build");

  await seedIgnored(clone, wt, { envFile: false, refresh: ["deps", "node_modules"] });

  expect(readFileSync(join(wt, "phx/deps/jason/mix.exs"), "utf8")).toBe("jason");
  expect(readFileSync(join(wt, "node_modules/clone"), "utf8")).toBe("clone");
  expect(existsSync(join(wt, "node_modules/own"))).toBe(false);
  expect(readFileSync(join(wt, "phx/_build/dev/app"), "utf8")).toBe("own build");
});

test("the seed clones with APFS clonefile on macOS and a reflink where the Linux file system has one", () => {
  expect(copyCommand("/c/deps", "/w/deps", "darwin")).toEqual(["cp", "-cR", "/c/deps", "/w/deps"]);
  expect(copyCommand("/c/deps", "/w/deps", "linux")).toEqual(["cp", "-R", "--reflink=auto", "/c/deps", "/w/deps"]);
  expect(copyCommand("/c/deps", "/w/deps", "freebsd")).toEqual(["cp", "-R", "/c/deps", "/w/deps"]);
});

test("a run's commits list oldest first, each with its parent", async () => {
  const repo = mkdtempSync(join(tmpdir(), "kaizen-git-"));
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, ["commit", "-q", "--allow-empty", "-m", "base"]);
  const base = await headSha(repo);
  await git(repo, ["commit", "-q", "--allow-empty", "-m", "first"]);
  const first = await headSha(repo);
  await git(repo, ["commit", "-q", "--allow-empty", "-m", "second\n\nbody"]);
  const second = await headSha(repo);

  expect(await listCommits(repo, base, second)).toEqual([
    { sha: first, parent: base, subject: "first" },
    { sha: second, parent: first, subject: "second" },
  ]);
});

test("Kaizen's git commands run no hook from a relative core.hooksPath, which git would run", async () => {
  const repo = mkdtempSync(join(tmpdir(), "kaizen-git-"));
  const ran = mkdtempSync(join(tmpdir(), "kaizen-ran-"));
  await git(repo, ["init", "-q", "-b", "main"]);
  mkdirSync(join(repo, ".husky"));
  for (const hook of ["pre-commit", "post-checkout", "post-merge"]) {
    writeFileSync(join(repo, ".husky", hook), `#!/bin/sh\ntouch ${ran}/${hook}\n`);
    chmodSync(join(repo, ".husky", hook), 0o755);
  }
  await git(repo, ["config", "core.hooksPath", ".husky"]);
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-q", "-m", "hooks"]);
  await git(repo, ["checkout", "-q", "-b", "side"]);
  await git(repo, ["commit", "-q", "--allow-empty", "-m", "side"]);
  await git(repo, ["checkout", "-q", "main"]);
  await git(repo, ["merge", "-q", "--ff-only", "side"]);
  expect(readdirSync(ran)).toEqual([]);

  await exec(["git", "commit", "-q", "--allow-empty", "-m", "by hand"], { cwd: repo });
  expect(readdirSync(ran)).toEqual(["pre-commit"]);
  await exec(["git", "commit", "-q", "--allow-empty", "-m", "agent"], { cwd: repo, env: withoutGitHooks(process.env) });
  expect(readdirSync(ran)).toEqual(["pre-commit"]);
});

test("the git hooks setting goes after the env's own git config entries", () => {
  expect(withoutGitHooks({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c" })).toEqual({
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "a.b",
    GIT_CONFIG_VALUE_0: "c",
    GIT_CONFIG_KEY_1: "core.hooksPath",
    GIT_CONFIG_VALUE_1: "/dev/null",
  });
  expect(withoutGitHooks({ PATH: "/bin" })).toEqual({
    PATH: "/bin",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/dev/null",
  });
});

test("base permissions are the permissions of the base branch's settings, or none", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kaizen-git-"));
  const origin = join(dir, "origin.git");
  const clone = join(dir, "clone");
  await git(dir, ["init", "-q", "--bare", "-b", "main", origin]);
  await git(dir, ["clone", "-q", origin, clone]);
  mkdirSync(join(clone, ".claude"));
  const publish = async (branch: string, settings: string) => {
    writeFileSync(join(clone, ".claude/settings.json"), settings);
    await git(clone, ["add", "."]);
    await git(clone, ["commit", "-q", "-m", branch]);
    await git(clone, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
  };
  await publish("kept", JSON.stringify({ permissions: { allow: ["Bash(mix test:*)"] }, hooks: { Stop: [] }, env: {} }));
  await publish("invalid", "{");
  await publish("no-permissions", JSON.stringify({ hooks: {} }));

  expect(await basePermissions(clone, "kept")).toEqual({ allow: ["Bash(mix test:*)"] });
  expect(await basePermissions(clone, "invalid")).toBeNull();
  expect(await basePermissions(clone, "no-permissions")).toBeNull();
  expect(await basePermissions(clone, "missing")).toBeNull();
});

test("a fork PR is checked out from GitHub's pull ref, never from origin's branch of the same name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kaizen-fork-"));
  const base = join(dir, "base.git");
  const fork = join(dir, "fork.git");
  const clone = join(dir, "clone");
  const author = join(dir, "author");
  await git(dir, ["init", "-q", "--bare", "-b", "main", base]);
  await git(dir, ["clone", "-q", base, clone]);
  writeFileSync(join(clone, "a.txt"), "base\n");
  await git(clone, ["add", "."]);
  await git(clone, ["commit", "-q", "-m", "base: init"]);
  await git(clone, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  await git(dir, ["clone", "-q", "--bare", base, fork]);
  await git(dir, ["clone", "-q", fork, author]);
  writeFileSync(join(author, "a.txt"), "fork\n");
  await git(author, ["commit", "-q", "-am", "fork: change"]);
  await git(author, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  const head = await headSha(author);
  const number = 3;
  await git(fork, ["push", "-q", base, `refs/heads/main:refs/pull/${number}/head`]);

  const wt = join(dir, "wt");
  await prepareWorktree(clone, wt, `kaizen/pr-${number}`, { number, headSha: head });
  expect(await headSha(wt)).toBe(head);
  expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("fork\n");

  const check = join(dir, "check");
  await checkoutDetached(clone, check, { number, headSha: head });
  expect(await headSha(check)).toBe(head);

  const stale = { number, headSha: (await git(clone, ["rev-parse", "origin/main"])).trim() };
  await expect(checkoutDetached(clone, check, stale)).rejects.toThrow(
    `GitHub's head of pull request #3 is ${head.slice(0, 7)}, not ${stale.headSha.slice(0, 7)} as Kaizen last fetched it.`,
  );
});

test("a line moves past the lines added and removed above it, and onto what replaced it when it changed", () => {
  // Line 3 changed into two lines, two lines added under line 5, lines 8 and 9 removed.
  const hunks = [
    { start: 3, count: 1, newStart: 3, newCount: 2 },
    { start: 5, count: 0, newStart: 7, newCount: 2 },
    { start: 8, count: 2, newStart: 10, newCount: 0 },
  ];
  expect([1, 3, 4, 5, 6, 8, 9, 10].map((line) => moveLine(hunks, line))).toEqual([1, 3, 5, 6, 9, 10, 10, 11]);
  expect(moveLine([{ start: 0, count: 0, newStart: 1, newCount: 2 }], 1)).toBe(3);
  expect(moveLine([{ start: 1, count: 2, newStart: 0, newCount: 0 }], 2)).toBe(1);
  expect(moveLine([{ start: 2, count: 3, newStart: 2, newCount: 1 }], 4)).toBe(2);
});

test("a file's hunks between two commits are read from git, and a deleted file has none", async () => {
  const repo = mkdtempSync(join(tmpdir(), "kaizen-git-"));
  await git(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "a.txt"), "1\n2\n3\n4\n5\n");
  writeFileSync(join(repo, "b.txt"), "b\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-q", "-m", "first"]);
  const first = await headSha(repo);
  writeFileSync(join(repo, "a.txt"), "1\nnew\n2\n3!\n4\n5\n");
  await git(repo, ["rm", "-q", "b.txt"]);
  await git(repo, ["commit", "-q", "-am", "second"]);
  const second = await headSha(repo);

  expect(await lineHunks(repo, first, second, "a.txt")).toEqual([
    { start: 1, count: 0, newStart: 2, newCount: 1 },
    { start: 3, count: 1, newStart: 4, newCount: 1 },
  ]);
  expect(await lineHunks(repo, first, second, "b.txt")).toBeNull();
  await expect(lineHunks(repo, "0".repeat(40), second, "a.txt")).rejects.toThrow();
});
