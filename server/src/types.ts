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

/** `commitSha` is the PR head the comment was written against; `runId` is null until an agent run picks it up. */
export type ReviewComment = {
  id: number;
  prId: number;
  path: string;
  side: Side;
  line: number;
  commitSha: string;
  body: string;
  runId: number | null;
  createdAt: string;
};

export type NewReviewComment = Pick<ReviewComment, "path" | "side" | "line" | "body">;

/** A local clone of a GitHub repo that agent worktrees branch off. */
export type Repo = {
  owner: string;
  repo: string;
  clonePath: string;
};

export type RunStatus = "running" | "succeeded" | "failed";

/** `startSha` and `endSha` bound the commits the agent made; `endSha` is null while running. */
export type AgentRun = {
  id: number;
  prId: number;
  status: RunStatus;
  worktreePath: string;
  startSha: string | null;
  endSha: string | null;
  result: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
};

/** One step of an agent run: what it said, or a tool call. */
export type RunEvent = {
  seq: number;
  kind: "text" | "tool";
  text: string;
};

export type AgentRunDetail = AgentRun & { events: RunEvent[] };

export type PullRequestDetail = {
  pr: PullRequest;
  files: FileDiff[];
  comments: ReviewComment[];
  repo: Repo | null;
  runs: AgentRun[];
};
