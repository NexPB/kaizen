import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, headSha } from "./git.ts";
import { followOutdated, toPullRequestMeta, toSection, toThreads } from "./github.ts";

const comment = {
  databaseId: 7,
  author: { login: "octo" },
  body: "Hi",
  createdAt: "2026-12-09T23:24:46Z",
  url: "u",
  commit: { oid: "head" },
  originalCommit: { oid: "first" },
};
const node = {
  id: "T",
  isResolved: false,
  isOutdated: false,
  path: "a.ts",
  line: 60,
  startLine: null,
  originalLine: 70,
  originalStartLine: null,
  diffSide: "RIGHT" as const,
  startDiffSide: null,
  comments: { nodes: [comment] },
};

test("maps sides and comments", () => {
  expect(toThreads([{ ...node, diffSide: "LEFT" }])).toEqual([
    {
      id: "T",
      path: "a.ts",
      side: "old",
      line: 60,
      startSide: null,
      startLine: null,
      commitSha: "head",
      outdated: false,
      resolved: false,
      comments: [{ id: 7, author: "octo", body: "Hi", createdAt: "2026-12-09 23:24:46", url: "u" }],
      head: { line: 60, startLine: null },
    },
  ]);
});

test("reads a start equal to the end as a single line", () => {
  const [thread] = toThreads([{ ...node, startLine: 60, startDiffSide: "RIGHT" }]);
  expect([thread!.startSide, thread!.startLine]).toEqual([null, null]);
});

test("keeps a range across sides", () => {
  const [thread] = toThreads([{ ...node, startLine: 49, startDiffSide: "LEFT" }]);
  expect([thread!.startSide, thread!.startLine, thread!.side, thread!.line]).toEqual(["old", 49, "new", 60]);
});

test("anchors an outdated thread to its lines on the commit it was left on", () => {
  const [thread] = toThreads([
    { ...node, isOutdated: true, line: null, originalStartLine: 52, startDiffSide: "RIGHT" },
  ]);
  expect([thread!.startLine, thread!.line, thread!.commitSha, thread!.outdated]).toEqual([52, 70, "first", true]);
  expect(thread!.head).toBeNull();
});

test("an outdated thread's lines are followed to the head, and stay unknown where git cannot follow them", async () => {
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  const repo = mkdtempSync(join(tmpdir(), "kaizen-github-"));
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, ["config", "user.name", "t"]);
  await git(repo, ["config", "user.email", "t@example.com"]);
  writeFileSync(join(repo, "a.txt"), "1\n2\n3\n4\n5\n6\n");
  writeFileSync(join(repo, "b.txt"), "b\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-q", "-m", "first"]);
  const first = await headSha(repo);
  writeFileSync(join(repo, "a.txt"), "0\n1\n2\n3!\n3!!\n4\n5\n6\n");
  await git(repo, ["rm", "-q", "b.txt"]);
  await git(repo, ["commit", "-q", "-am", "second"]);
  const head = await headSha(repo);
  const [outdated] = toThreads([{ ...node, isOutdated: true, line: null, originalLine: 5 }]);
  const thread = { ...outdated!, path: "a.txt", commitSha: first };

  const threads = await followOutdated(repo, head, [
    thread,
    { ...thread, line: 2, startSide: "new", startLine: 1 },
    { ...thread, line: 4, startSide: "new", startLine: 2 },
    { ...thread, side: "old" },
    { ...thread, path: "b.txt", line: 1 },
    { ...thread, commitSha: "0".repeat(40) },
  ]);
  expect(threads.map((t) => t.head)).toEqual([
    { line: 7, startLine: null },
    { line: 3, startLine: 2 },
    { line: 6, startLine: null },
    null,
    null,
    null,
  ]);
});

test("names a deleted author ghost", () => {
  const [thread] = toThreads([{ ...node, comments: { nodes: [{ ...comment, author: null }] } }]);
  expect(thread!.comments[0]!.author).toBe("ghost");
});

test("maps a search, with the Kaizen id of each PR opened here and its review state", () => {
  const pr = {
    number: 3,
    title: "Fix",
    url: "https://github.com/o/r/pull/3",
    isDraft: true,
    state: "OPEN",
    updatedAt: "2026-12-10T03:01:57Z",
    headRefName: "fix",
    reviewDecision: "CHANGES_REQUESTED" as const,
    additions: 12,
    deletions: 3,
    author: null,
    repository: { name: "r", owner: { login: "o" } },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "ERROR" } } }] },
    reviewThreads: {
      nodes: [
        { isResolved: false, comments: { nodes: [{ author: { login: "alice" } }] } },
        { isResolved: false, comments: { nodes: [{ author: { login: "Me" } }] } },
        { isResolved: true, comments: { nodes: [{ author: { login: "alice" } }] } },
        { isResolved: false, comments: { nodes: [{ author: null }] } },
      ],
    },
  };
  const section = toSection("is:pr author:@me", { issueCount: 120, nodes: [pr] }, new Map([[pr.url, 9]]), "me");
  expect(section).toEqual({
    total: 120,
    searchUrl: "https://github.com/search?type=pullrequests&q=is%3Apr%20author%3A%40me",
    prs: [
      {
        url: pr.url,
        owner: "o",
        repo: "r",
        number: 3,
        title: "Fix",
        author: "ghost",
        state: "OPEN",
        isDraft: true,
        headRef: "fix",
        updatedAt: "2026-12-10 03:01:57",
        requestedAt: null,
        kaizenId: 9,
        reviewDecision: "CHANGES_REQUESTED",
        checks: "FAILURE",
        threadsAwaitingYou: 2,
        additions: 12,
        deletions: 3,
      },
    ],
  });
});

test("reads a PR without checks as having none", () => {
  const pr = {
    number: 4,
    title: "Docs",
    url: "https://github.com/o/r/pull/4",
    isDraft: false,
    state: "OPEN",
    updatedAt: "2026-12-10T03:01:57Z",
    headRefName: "docs",
    reviewDecision: null,
    additions: 1,
    deletions: 0,
    author: { login: "o" },
    repository: { name: "r", owner: { login: "o" } },
    commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
    reviewThreads: { nodes: [] },
  };
  const [mapped] = toSection("q", { issueCount: 1, nodes: [pr] }, new Map(), "o").prs;
  expect(mapped).toMatchObject({ checks: null, reviewDecision: null, threadsAwaitingYou: 0 });
});

test("reads when the viewer was last asked to review, by name before through a team", () => {
  const pr = {
    number: 5,
    title: "Ask",
    url: "https://github.com/o/r/pull/5",
    isDraft: false,
    state: "OPEN",
    updatedAt: "2026-12-10T03:01:57Z",
    headRefName: "ask",
    reviewDecision: null,
    additions: 1,
    deletions: 0,
    author: { login: "o" },
    repository: { name: "r", owner: { login: "o" } },
    commits: { nodes: [] },
    reviewThreads: { nodes: [] },
  };
  const asked = (...events: { createdAt: string; requestedReviewer: { __typename: string; login?: string } | null }[]) =>
    toSection("q", { issueCount: 1, nodes: [{ ...pr, timelineItems: { nodes: events } }] }, new Map(), "Me").prs[0]!.requestedAt;
  const user = (login: string, createdAt: string) => ({ createdAt, requestedReviewer: { __typename: "User", login } });
  const team = (createdAt: string) => ({ createdAt, requestedReviewer: { __typename: "Team" } });

  expect(asked(user("me", "2026-10-01T00:00:00Z"), user("me", "2026-12-01T00:00:00Z"), user("bob", "2026-12-05T00:00:00Z"))).toBe(
    "2026-12-01 00:00:00",
  );
  expect(asked(team("2026-11-01T00:00:00Z"), user("bob", "2026-12-05T00:00:00Z"))).toBe("2026-11-01 00:00:00");
  expect(asked(user("bob", "2026-12-05T00:00:00Z"), { createdAt: "2026-12-06T00:00:00Z", requestedReviewer: null })).toBeNull();
  expect(toSection("q", { issueCount: 1, nodes: [pr] }, new Map(), "me").prs[0]!.requestedAt).toBeNull();
});

test("reads a fork PR's head repo and whether its maintainers can push to it", () => {
  const view = {
    title: "Fix",
    author: { login: "shahinsamiur" },
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    headRefName: "main",
    headRefOid: "6e72aa76c9b4e34869300bf1c94cac761cd98ad2",
    isCrossRepository: true,
    headRepository: { id: "R_kgDOVRrTiA", name: "TypeScript", nameWithOwner: "shahinsamiur/TypeScript" },
    maintainerCanModify: true,
    body: "",
  };
  expect(toPullRequestMeta(view)).toMatchObject({
    headRef: "main",
    isCrossRepository: true,
    headRepo: "shahinsamiur/TypeScript",
    maintainerCanModify: true,
  });
  expect(toPullRequestMeta({ ...view, headRepository: null }).headRepo).toBeNull();
});
