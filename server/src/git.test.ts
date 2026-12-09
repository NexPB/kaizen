import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, headSha, listCommits, seedIgnored } from "./git.ts";

Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
});

test("a worktree gets the clone's ignored deps, builds and .env, and keeps what it already has", async () => {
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

  await seedIgnored(clone, wt);

  expect(readFileSync(join(wt, "phx/deps/jason/mix.exs"), "utf8")).toBe("jason");
  expect(readFileSync(join(wt, "phx/_build/dev/app"), "utf8")).toBe("built");
  expect(readFileSync(join(wt, "phx/.env"), "utf8")).toBe("SECRET=1");
  expect(existsSync(join(wt, "phx/tmp"))).toBe(false);
  expect(existsSync(join(wt, "node_modules/own"))).toBe(true);
  expect(existsSync(join(wt, "node_modules/clone"))).toBe(false);
  expect((await git(wt, ["status", "--porcelain"])).trim()).toBe("");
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
