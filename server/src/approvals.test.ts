import { expect, test } from "bun:test";
import { decide, NeedsApprovalError, requireApproval, type ApprovalNeed } from "./approvals.ts";
import { getApproval, upsertPullRequest } from "./db.ts";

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
