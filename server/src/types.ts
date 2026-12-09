export type PullRequest = {
  id: number;
  url: string;
  owner: string;
  repo: string;
  number: number;
  title: string;
  author: string;
  state: string;
  isDraft: boolean;
  baseRef: string;
  headRef: string;
  headSha: string;
  updatedAt: string;
};

export type FileStatus = "added" | "deleted" | "modified" | "renamed";

/** `oldLine` is null for additions and `newLine` is null for deletions. */
export type DiffLine = {
  kind: "context" | "add" | "del";
  oldLine: number | null;
  newLine: number | null;
  text: string;
};

export type Hunk = {
  header: string;
  lines: DiffLine[];
};

/** `oldPath` differs from `path` only when the file was renamed. */
export type FileDiff = {
  path: string;
  oldPath: string;
  status: FileStatus;
  binary: boolean;
  hunks: Hunk[];
};

/** `old` anchors to a deleted line's old number; `new` anchors to an added or context line's new number. */
export type Side = "old" | "new";

/**
 * A comment anchors to a line of the diff `baseSha..commitSha`. `baseSha` is null on the PR's own diff,
 * where `commitSha` is the PR head; on a round's diff the pair is that run's `startSha` and `endSha`.
 * `startSide` and `startLine` mark the first line of a multi-line comment, which ends at `side` and `line`;
 * both are null on a single-line comment. `runId` is null until an agent run picks the comment up.
 */
export type ReviewComment = {
  id: number;
  prId: number;
  path: string;
  side: Side;
  line: number;
  startSide: Side | null;
  startLine: number | null;
  baseSha: string | null;
  commitSha: string;
  body: string;
  runId: number | null;
  createdAt: string;
};

export type NewReviewComment = Pick<ReviewComment, "path" | "side" | "line" | "startSide" | "startLine" | "body">;

/** A local clone of a GitHub repo that agent worktrees branch off. */
export type Repo = {
  owner: string;
  repo: string;
  clonePath: string;
};

export type RunStatus = "running" | "succeeded" | "failed";

/** What the reviewer did with a round's commits. */
export type RunOutcome = "pushed" | "discarded";

/**
 * `startSha` and `endSha` bound the commits the agent made; `endSha` is null while running.
 * `outcome` is null until the reviewer pushes or discards the commits.
 */
export type AgentRun = {
  id: number;
  prId: number;
  status: RunStatus;
  outcome: RunOutcome | null;
  worktreePath: string;
  startSha: string | null;
  endSha: string | null;
  result: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
};

/**
 * One entry of a run's log, in order: a `setup` step Kaizen starts before the agent can work,
 * or what the agent said (`text`) or called (`tool`). A failed run whose last event is `setup` failed at that step.
 * `refused` names a tool call the CLI's permissions denied, once per distinct call, logged when the agent finishes.
 * `at` is when the event was logged, in the format of `startedAt`; null on events logged before it was recorded.
 */
export type RunEvent = {
  seq: number;
  kind: "setup" | "text" | "tool" | "refused";
  text: string;
  at: string | null;
};

/** A commit an agent run made; `subject` is the first line of its message. */
export type RunCommit = {
  sha: string;
  subject: string;
};

export type ReplyAction = "changed" | "no_change" | "declined";

/** What the agent reported doing with one comment in one run. `commits` holds full SHAs and is empty unless `changed`. */
export type CommentReply = {
  commentId: number;
  action: ReplyAction;
  reason: string;
  commits: string[];
};

/** `commits` lists the run's commits oldest first, read from its worktree. */
export type AgentRunDetail = AgentRun & { events: RunEvent[]; commits: RunCommit[]; replies: CommentReply[] };

/** The PR's agent worktree. `uncommitted` lists paths whose changes no commit holds; empty when no worktree exists. */
export type Worktree = { uncommitted: string[] };

export type PullRequestDetail = {
  pr: PullRequest;
  files: FileDiff[];
  comments: ReviewComment[];
  repo: Repo | null;
  runs: AgentRun[];
};
