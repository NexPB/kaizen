import { expect, test } from "bun:test";
import { decide, NeedsApprovalError, requireApproval, trustAuthorOf, type ApprovalNeed } from "./approvals.ts";
import { getApproval, isTrustedAuthor, requestApproval, upsertPullRequest } from "./db.ts";

const meta = {
  title: "t",
  author: "a",
  state: "OPEN",
  isDraft: false,
  baseRef: "main",
  headRef: "f",
  headSha: "aaa",
  isCrossRepository: false,
  headRepo: "o/r",
  maintainerCanModify: false,
  body: "",
};

const need = (digest: string): ApprovalNeed => ({
  kind: "mise-config",
  digest,
  details: { baseRef: "main", files: [{ path: "mise.toml", status: "added", patch: "@@ -0,0 +1 @@\n+[env]\n" }] },
  reason: "The mise config differs from main",
});

function stopped(prId: number, n: ApprovalNeed | null) {
  try {
    requireApproval(prId, n);
  } catch (e) {
    if (e instanceof NeedsApprovalError) return { approval: e.approval, message: e.message };
    throw e;
  }
  return null;
}

test("an action goes on with nothing to approve, or once the reviewer approved that exact content", () => {
  const pr = upsertPullRequest("https://github.com/o/gate/pull/1", { owner: "o", repo: "gate", number: 1 }, meta);
  expect(stopped(pr.id, null)).toBeNull();

  const first = stopped(pr.id, need("d1"))!;
  expect(first.message).toBe("The mise config differs from main");
  expect(first.approval).toMatchObject({ prId: pr.id, kind: "mise-config", digest: "d1", status: "pending", decidedAt: null });
  expect(first.approval.details).toEqual(need("d1").details);
  expect(stopped(pr.id, need("d1"))!.approval.id).toBe(first.approval.id);

  expect(decide(first.approval.id, true)).toMatchObject({ status: "approved", decidedAt: expect.any(String) });
  expect(stopped(pr.id, need("d1"))).toBeNull();
  expect(getApproval(first.approval.id)?.status).toBe("approved");

  const pushed = stopped(pr.id, need("d2"))!;
  expect(pushed.approval.id).not.toBe(first.approval.id);
  expect(pushed.approval.status).toBe("pending");
});

test("a declined request stops the action, and a new attempt asks again", () => {
  const pr = upsertPullRequest("https://github.com/o/gate/pull/2", { owner: "o", repo: "gate", number: 2 }, meta);
  const asked = stopped(pr.id, need("d"))!.approval;

  expect(decide(asked.id, false)).toMatchObject({ status: "declined" });
  expect(decide(asked.id, true)).toBeNull();

  const again = stopped(pr.id, need("d"))!.approval;
  expect(again).toMatchObject({ id: asked.id, status: "pending", decidedAt: null });
});

test("approvals are per pull request", () => {
  const a = upsertPullRequest("https://github.com/o/gate/pull/3", { owner: "o", repo: "gate", number: 3 }, meta);
  const b = upsertPullRequest("https://github.com/o/gate/pull/4", { owner: "o", repo: "gate", number: 4 }, meta);
  decide(stopped(a.id, need("same"))!.approval.id, true);
  expect(stopped(b.id, need("same"))?.approval.status).toBe("pending");
});

test("trusting a head's author approves it and trusts the author in the PR's repo only", () => {
  const pr = upsertPullRequest("https://github.com/o/trust/pull/1", { owner: "o", repo: "trust", number: 1 }, meta);
  const details = { author: "Mate", login: "a", head: "h1", baseRef: "main", since: null, commits: 1, committers: [], files: [] };
  const head = requestApproval(pr.id, "author", "h1", details);

  expect(trustAuthorOf(head.id)).toMatchObject({ id: head.id, status: "approved" });
  expect(isTrustedAuthor("o", "trust", "mate")).toBe(true);
  expect(isTrustedAuthor("o", "other", "mate")).toBe(false);
  expect(trustAuthorOf(head.id)).toBeNull();
});

test("only a pending head-commit request trusts an author", () => {
  const pr = upsertPullRequest("https://github.com/o/trust/pull/2", { owner: "o", repo: "trust", number: 2 }, meta);
  const mise = stopped(pr.id, need("m"))!.approval;
  expect(trustAuthorOf(mise.id)).toBeNull();
  expect(getApproval(mise.id)?.status).toBe("pending");
  expect(isTrustedAuthor("o", "trust", "a")).toBe(false);
});
