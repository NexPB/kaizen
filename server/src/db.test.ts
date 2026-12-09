import { expect, test } from "bun:test";
import { getPullRequestDiff, listPullRequests, savePullRequestDiff, upsertPullRequest } from "./db.ts";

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
};

test("keeps the stored diff until the head or the base changes", () => {
  const { id } = upsertPullRequest(url, ref, meta);
  expect(getPullRequestDiff(id)).toBeNull();

  savePullRequestDiff(id, "diff at aaa");
  upsertPullRequest(url, ref, { ...meta, title: "renamed" });
  expect(getPullRequestDiff(id)).toBe("diff at aaa");
  expect(listPullRequests().find((pr) => pr.id === id)).not.toHaveProperty("diff");

  upsertPullRequest(url, ref, { ...meta, headSha: "bbb" });
  expect(getPullRequestDiff(id)).toBeNull();

  savePullRequestDiff(id, "diff at bbb");
  upsertPullRequest(url, ref, { ...meta, headSha: "bbb", baseRef: "release" });
  expect(getPullRequestDiff(id)).toBeNull();
});
