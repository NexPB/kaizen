import { db, decideApproval, getApproval, getPullRequest, requestApproval, trustAuthor } from "./db.ts";
import type { Approval, ApprovalAsked, ApprovalDetails, ApprovalKind } from "./types.ts";

/**
 * What a detector found that the reviewer must approve before an action goes on: content of `kind` named by
 * `digest`. `reason` tells the reviewer what the action needs approved and why, as one sentence with no final period.
 */
export type ApprovalNeed = {
  [K in ApprovalKind]: { kind: K; digest: string; details: ApprovalDetails[K]; reason: string };
}[ApprovalKind];

/** An action stopped because `approval` is not approved; the message is the need's `reason`. */
export class NeedsApprovalError extends Error {
  constructor(
    readonly approval: Approval,
    reason: string,
  ) {
    super(reason);
  }
}

/**
 * Returns when `need` is null or the reviewer approved its digest on PR `prId`.
 * Throws `NeedsApprovalError` otherwise, after recording the request as pending.
 */
export function requireApproval(prId: number, need: ApprovalNeed | null): void {
  if (!need) return;
  const approval = requestApproval(prId, need.kind, need.digest, need.details);
  if (approval.status !== "approved") throw new NeedsApprovalError(approval, need.reason);
}

/** Records each of `needs` on PR `prId` as `requireApproval` does, and returns those not approved. */
export function askApprovals(prId: number, needs: (ApprovalNeed | null)[]): ApprovalAsked[] {
  return needs
    .filter((need) => need !== null)
    .map((need) => ({ approval: requestApproval(prId, need.kind, need.digest, need.details), reason: need.reason }))
    .filter(({ approval }) => approval.status !== "approved");
}

/** Records the reviewer's decision on pending request `id`; null when no request with `id` is pending. */
export function decide(id: number, approved: boolean): Approval | null {
  return decideApproval(id, approved ? "approved" : "declined");
}

/**
 * Approves pending `author` request `id` and trusts its PR's author in the PR's repo from then on.
 * Null when no `author` request with `id` is pending.
 */
export const trustAuthorOf = db.transaction((id: number): Approval | null => {
  const approval = getApproval(id);
  if (approval?.kind !== "author" || approval.status !== "pending") return null;
  const pr = getPullRequest(approval.prId)!;
  trustAuthor(pr.owner, pr.repo, approval.details.author);
  return decideApproval(id, "approved");
});
