import { expect, test } from "bun:test";
import { isRepoName, parsePullRequestUrl } from "./prurl.ts";

test("parses a PR URL, with or without a tab, query or fragment after the number", () => {
  const ref = { owner: "cli", repo: "cli", number: 12 };
  expect(parsePullRequestUrl(" https://github.com/cli/cli/pull/12 ")).toEqual(ref);
  expect(parsePullRequestUrl("https://github.com/cli/cli/pull/12/files")).toEqual(ref);
  expect(parsePullRequestUrl("https://github.com/cli/cli/pull/12?w=1")).toEqual(ref);
  expect(parsePullRequestUrl("https://github.com/cli/cli/pull/12#discussion_r1")).toEqual(ref);
  expect(parsePullRequestUrl("https://github.com/my-org/repo.js_v2-x/pull/3")).toEqual({ owner: "my-org", repo: "repo.js_v2-x", number: 3 });
  expect(parsePullRequestUrl("https://github.com/o/.github/pull/1")).toEqual({ owner: "o", repo: ".github", number: 1 });
  expect(parsePullRequestUrl("https://github.com/o/.../pull/1")).toEqual({ owner: "o", repo: "...", number: 1 });
  expect(parsePullRequestUrl("https://github.com/octocat_acme/r/pull/1")).toEqual({ owner: "octocat_acme", repo: "r", number: 1 });
});

test("rejects a PR URL whose owner or repo could leave the API path", () => {
  for (const url of [
    "https://github.com/cli/cli?x=/pull/1",
    "https://github.com/cli/cli#x/pull/1",
    "https://github.com/cli%2Fcli/x/pull/1",
    "https://github.com/cli/cli%2F..%2Fx/pull/1",
    "https://github.com/cli/../pull/1",
    "https://github.com/cli/./pull/1",
    "https://github.com/../cli/pull/1",
    "https://github.com/cli/c li/pull/1",
    `https://github.com/${"a".repeat(40)}/cli/pull/1`,
    `https://github.com/cli/${"a".repeat(101)}/pull/1`,
    "https://github.com/cli/cli/pull/1x",
    "https://github.com/cli/cli/pull/",
    "https://github.com/cli/cli/issues/1",
    "http://github.com/cli/cli/pull/1",
    "https://github.com.evil/cli/cli/pull/1",
    "https://github.com/cli/cli/pull/1 x",
  ]) {
    expect(parsePullRequestUrl(url)).toBeNull();
  }
});

test("accepts only repo names GitHub allows", () => {
  expect(isRepoName("cli", "cli")).toBe(true);
  expect(isRepoName("my-org", ".github")).toBe(true);
  expect(isRepoName("cli", "..")).toBe(false);
  expect(isRepoName("cli", ".")).toBe(false);
  expect(isRepoName("..", "cli")).toBe(false);
  expect(isRepoName("cli", "cli/../x")).toBe(false);
  expect(isRepoName("cli", "cli?x=")).toBe(false);
  expect(isRepoName("cli", "")).toBe(false);
});
