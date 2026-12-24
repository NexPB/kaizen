/**
 * `archivedAt` is when the reviewer archived the PR in Kaizen, null while it is active.
 * `headRepo` is the `owner/name` of the repo that holds `headRef`, null when GitHub has none (a deleted fork).
 * `isCrossRepository`, `headRepo` and `maintainerCanModify` are null until Kaizen fetches the PR again.
 */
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
  isCrossRepository: boolean | null;
  headRepo: string | null;
  maintainerCanModify: boolean | null;
  updatedAt: string;
  archivedAt: string | null;
};

/** GitHub's verdict from the PR's required reviews; null when the base branch requires none. */
export type ReviewDecision = "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED";

/** The combined state of the checks on the PR's head commit; null when it has none. */
export type ChecksState = "SUCCESS" | "FAILURE" | "PENDING";

/**
 * A pull request from GitHub's search; `kaizenId` is its id in Kaizen, null when it was never opened here.
 * `threadsAwaitingYou` counts the unresolved review threads whose last comment is not by the signed-in user.
 */
export type GitHubPullRequest = {
  url: string;
  owner: string;
  repo: string;
  number: number;
  title: string;
  author: string;
  state: string;
  isDraft: boolean;
  headRef: string;
  updatedAt: string;
  /** When the reviewer was last asked to review, by name or else through a team; null outside review requests. */
  requestedAt: string | null;
  kaizenId: number | null;
  reviewDecision: ReviewDecision | null;
  checks: ChecksState | null;
  threadsAwaitingYou: number;
  additions: number;
  deletions: number;
};

/** The first 100 matches of one search, last updated first; `total` counts every match, `searchUrl` shows them on GitHub. */
export type DashboardSection = { prs: GitHubPullRequest[]; total: number; searchUrl: string };

/** `personal` = repos owned by the user `gh` is signed in as, `work` = every other repo. */
export type Workspace = "work" | "personal";

/** The open pull requests of the user `gh` is signed in as, in one workspace. */
export type Dashboard = { created: DashboardSection; reviewRequested: DashboardSection };

/**
 * The last round of an open, active PR in Kaizen, when it waits for the reviewer: it made commits that are
 * neither pushed nor discarded, or it failed with none. A round the reviewer stopped never waits.
 */
export type WaitingRound = {
  pr: PullRequest;
  runId: number;
  status: Exclude<RunStatus, "running">;
  hasCommits: boolean;
  error: string | null;
  finishedAt: string;
};

/** Comments on `pr` not sent to the agent yet: `count` of them, the last added at `lastAt`. */
export type UnsentComments = { pr: PullRequest; count: number; lastAt: string };

/** The latest discussion of `pr`, whose newest reply, from `repliedAt`, the reviewer has not seen. */
export type UnseenDiscussion = { pr: PullRequest; discussionId: number; repliedAt: string };

/** What waits for the reviewer in Kaizen itself, in the order each began to wait. */
export type KaizenWaiting = { rounds: WaitingRound[]; unsent: UnsentComments[]; discussions: UnseenDiscussion[]; slices: Slice[] };

/** One page of the active or the archived PRs; `active` and `archived` count every PR, not only this page's. */
export type PullRequestPage = {
  prs: PullRequest[];
  page: number;
  pageSize: number;
  active: number;
  archived: number;
};

export type FileStatus = "added" | "deleted" | "modified" | "renamed";

/**
 * `oldPath` differs from `path` only when the file was renamed. `patch` is the file's section of `git diff`, headers included.
 * `digest` is the SHA-1 of `patch`, in hex.
 */
export type FileDiff = {
  path: string;
  oldPath: string;
  status: FileStatus;
  binary: boolean;
  patch: string;
  digest: string;
};

/** The reviewer marked the change `digest` to file `path` as viewed; a new change to the file has a new digest. */
export type ViewedFile = { path: string; digest: string };

/** A viewed change and the view it was marked in: null for the PR's diff, else the run whose round it is. */
export type ViewedChange = ViewedFile & { runId: number | null };

/** A change the triage agent judged to need no review, and marked viewed; `reason` is a short phrase. */
export type SkippedFile = ViewedFile & { reason: string };

/** The triage agent's work on the PR's diff. `error` is why its last attempt failed, null otherwise. */
export type Triage = { running: boolean; error: string | null; skipped: SkippedFile[] };

/** `viewed` includes the changes the triage agent marked viewed. */
export type TriageStatus = { triage: Triage; viewed: ViewedChange[] };

/** Changed files that serve one intent; `summary` is Markdown, empty on the group of files the agent left out. */
export type FileGroup = { label: string; summary: string; paths: string[] };

/**
 * The grouping agent's split of the PR's diff into groups, in review order; each path is in one group.
 * `summary` is Markdown about the whole PR; `digests` holds the digest of each path at the time it ran.
 */
export type Grouping = { summary: string; groups: FileGroup[]; digests: Record<string, string>; createdAt: string };

/** The grouping agent's work on the PR's diff. `error` is why its last attempt failed, null otherwise. */
export type GroupingState = { running: boolean; error: string | null; grouping: Grouping | null };

/** `old` anchors to a deleted line's old number; `new` anchors to an added or context line's new number. */
export type Side = "old" | "new";

/**
 * A comment anchors to a line of the diff `baseSha..commitSha`. `baseSha` is null on the PR's own diff,
 * where `commitSha` is the PR head; on a round's diff the pair is that run's `startSha` and `endSha`.
 * `startSide` and `startLine` mark the first line of a multi-line comment, which ends at `side` and `line`;
 * both are null on a single-line comment. `line` is null on a comment about the whole file, whose `side` is `old`
 * only when the file was deleted. `runId` is null until an agent run picks the comment up.
 * `githubThreadId` names the GitHub review thread the comment was made from, null on the reviewer's own.
 * `reply` is what the agent reported doing with the comment in run `runId`, null until it reports.
 */
export type ReviewComment = {
  id: number;
  prId: number;
  path: string;
  side: Side;
  line: number | null;
  startSide: Side | null;
  startLine: number | null;
  baseSha: string | null;
  commitSha: string;
  body: string;
  runId: number | null;
  githubThreadId: string | null;
  createdAt: string;
  reply: CommentReply | null;
};

/**
 * One comment of a GitHub review thread; `id` is its REST id, as in the `#discussion_r<id>` of `url`.
 * `createdAt` is in the format of `ReviewComment.createdAt`.
 */
export type GitHubComment = { id: number; author: string; body: string; createdAt: string; url: string };

/**
 * A review thread on the pull request on GitHub, anchored as a `ReviewComment` on the PR's diff.
 * The lines are on `commitSha`: the PR's head, or the commit an `outdated` thread was left on, whose lines
 * the head no longer has. `line` is null on a thread about the whole file; `commitSha` is null when GitHub
 * no longer has the commit.
 */
export type GitHubThread = {
  id: string;
  path: string;
  side: Side;
  line: number | null;
  startSide: Side | null;
  startLine: number | null;
  commitSha: string | null;
  outdated: boolean;
  resolved: boolean;
  comments: GitHubComment[];
  /**
   * The thread's lines on the PR's head, on the sides `side` and `startSide` name. An outdated new-side thread's lines are
   * followed from `commitSha` to the head; null when they cannot be, or for a whole-file thread.
   */
  head: { line: number; startLine: number | null } | null;
};

export type NewReviewComment = Pick<ReviewComment, "path" | "side" | "line" | "startSide" | "startLine" | "body"> &
  Partial<Pick<ReviewComment, "githubThreadId">>;

/**
 * A local clone of a GitHub repo that agent worktrees branch off.
 * `testCommand` runs the repo's tests from its root, through `sh -c`; null when Kaizen infers it.
 */
export type Repo = {
  owner: string;
  repo: string;
  clonePath: string;
  testCommand: string | null;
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
 * The text of `tool` and `refused` is the tool's name, a space, then its main argument or its input as JSON.
 * `refused` names a tool call the CLI's permissions denied, once per distinct call, logged when the agent finishes.
 * `at` is when the event was logged, in the format of `startedAt`; null on events logged before it was recorded.
 */
export type RunEvent = {
  seq: number;
  kind: "setup" | "text" | "tool" | "refused";
  text: string;
  at: string | null;
};

/** A commit an agent run made; `parent` is its first parent and `subject` the first line of its message. */
export type RunCommit = {
  sha: string;
  parent: string;
  subject: string;
};

/** One commit of a round, with its diff against its first parent. */
export type CommitDetail = { runId: number; commit: RunCommit; files: FileDiff[] };

export type ReplyAction = "changed" | "no_change" | "declined";

/**
 * What the agent reported doing with one comment in one run. `commits` holds full SHAs and is empty unless `changed`.
 * `githubReplyUrl` links the reply the reviewer posted from it to the comment's GitHub thread, null until posted.
 */
export type CommentReply = {
  commentId: number;
  action: ReplyAction;
  reason: string;
  commits: string[];
  githubReplyUrl: string | null;
};

/** A reply as the agent reports it, before the reviewer can post it. */
export type AgentReport = Omit<CommentReply, "githubReplyUrl">;

/**
 * `commits` lists the run's commits oldest first, read from its worktree.
 * `approval` is the request that stopped the run before it could go on, null on any other run.
 */
export type AgentRunDetail = AgentRun & {
  events: RunEvent[];
  commits: RunCommit[];
  replies: CommentReply[];
  approval: Approval | null;
};

/** A file that differs from the base branch's; `patch` is the diff's hunks, from its first `@@` line. */
export type ChangedFile = { path: string; status: "added" | "deleted" | "modified"; patch: string };

/** What the reviewer is shown for each kind of approval. */
export type ApprovalDetails = {
  /** The checkout's mise config files that differ from those on `baseRef`. */
  "mise-config": { baseRef: string; files: ChangedFile[] };
  /**
   * Head commit `head` of a PR that `author` wrote and the reviewer, `gh` login `login` (null when unknown), did not.
   * `since` is the head the reviewer last approved on the PR, or else `baseRef`'s merge base with `head` (null when
   * `baseRef` was never fetched). `commits` counts the commits from `since` to `head`, by `committers` (git author
   * names). `files` holds the changes to files that make Kaizen or the tools it runs execute code; `omitted` counts
   * the lines left out of a long `patch`.
   */
  author: {
    author: string;
    login: string | null;
    head: string;
    baseRef: string;
    since: { sha: string; approved: boolean } | null;
    commits: number;
    committers: string[];
    files: (ChangedFile & { omitted: number })[];
  };
};

export type ApprovalKind = keyof ApprovalDetails;

export type ApprovalStatus = "pending" | "approved" | "declined";

/**
 * The reviewer's decision on content of `kind` in a PR, which an action must not use until it is approved.
 * `digest` names that exact content: a change to it needs a new approval. `decidedAt` is null while pending.
 */
export type Approval = {
  [K in ApprovalKind]: {
    id: number;
    prId: number;
    kind: K;
    digest: string;
    details: ApprovalDetails[K];
    status: ApprovalStatus;
    requestedAt: string;
    decidedAt: string | null;
  };
}[ApprovalKind];

/** A request an action waits on: the approval, still pending or declined, and `reason`, why the action needs it. */
export type ApprovalAsked = { approval: Approval; reason: string };

/** The PR's agent worktree. `uncommitted` lists paths whose changes no commit holds; empty when no worktree exists. */
export type Worktree = { uncommitted: string[] };

/** `cached` is true when `pr` and `files` come from the last fetch, without asking GitHub; `?refresh` asks. */
export type PullRequestDetail = {
  pr: PullRequest;
  /** The PR's description as Markdown; empty when it has none. */
  description: string;
  files: FileDiff[];
  comments: ReviewComment[];
  repo: Repo | null;
  runs: AgentRun[];
  viewed: ViewedChange[];
  triage: Triage;
  grouping: GroupingState;
  testCheck: TestCheck;
  /** Why Kaizen refuses to push a round to the PR's head branch; null when it can push. */
  pushRefusal: string | null;
  /** The open slice this PR came from, whose agent the reviewer can reply to; null when there is none. */
  slice: { id: number; number: number } | null;
  cached: boolean;
};

/**
 * One entry of a discussion: `user` is a message the reviewer sent (the first is the `/code-review` command),
 * `text` and `tool` are the agent's, `refused` a tool call its permissions denied, `error` why a reply failed.
 * The last `text` of a reply is its answer.
 */
export type DiscussionEvent = {
  seq: number;
  kind: "user" | "text" | "tool" | "refused" | "error";
  text: string;
  at: string;
};

/**
 * A Claude session over a read-only checkout of the PR at `headSha`, started by `/code-review`, that the reviewer
 * keeps asking questions in. `running` is true while the agent replies.
 */
export type Discussion = {
  id: number;
  prId: number;
  headSha: string;
  startedAt: string;
  running: boolean;
  events: DiscussionEvent[];
  /** The request that stopped a reply before the agent started, null when none did. */
  approval: Approval | null;
  /** Comments the reviewer posted on GitHub on the new side at `headSha`, oldest first. */
  githubComments: GitHubLineComment[];
};

/** A comment posted on GitHub on the PR diff's `line` of `path`; `url` is the comment's on GitHub. */
export type GitHubLineComment = { path: string; line: number; url: string };

/**
 * What undoing one hunk did to the repo's tests: `caught` = named tests failed, `missed` = every test passed or no
 * test runs the hunk's lines, `needed` = the code did not compile, `broke` = the run failed without naming a test or a compile error.
 */
export type HunkOutcome = "caught" | "missed" | "needed" | "broke";

/** A test that failed; `location` is its `path:line` when the runner prints it. */
export type FailedTest = { name: string; location: string | null };

/**
 * The tests that fail when hunk `hunk` of `path` is undone at the PR's head; `hunk` counts the file's hunks from 0.
 * `tests` leaves out tests that already fail on the head.
 * `output` is the compile errors on `needed`, the end of the run's output on `caught` and `broke`, null on `missed`.
 * `coveredBy` is the test files that run the hunk's added lines, which alone ran; null when the whole suite ran.
 */
export type HunkCheck = {
  path: string;
  hunk: number;
  outcome: HunkOutcome;
  tests: FailedTest[];
  output: string | null;
  coveredBy: string[] | null;
};

/**
 * The PR head's hunk checks. `command` is the test command a check runs, null when none is set or inferred.
 * `done` of `total` hunks are checked while `running`, after `measured` of `files` test files ran with coverage;
 * `error` is why the last check stopped, null otherwise.
 */
/**
 * A source file's line coverage at the PR's head: `tests` are the test files that run any of its lines, and `lines`
 * pairs each executable line (new side) with the indexes in `tests` of the files that run it, empty when none does.
 */
export type FileCoverage = { tests: string[]; lines: [line: number, tests: number[]][] };

export type TestCheck = {
  command: string | null;
  running: boolean;
  measured: number;
  files: number;
  done: number;
  total: number;
  error: string | null;
  hunks: HunkCheck[];
  /** The changed source files' coverage, keyed by path; empty when the check measured none. */
  coverage: Record<string, FileCoverage>;
  /** The request that stopped the last check before it ran anything, null otherwise. */
  approval: Approval | null;
  /** Whether the last check ran its commands outside the sandbox, because agents.json turns it off. */
  unsandboxed: boolean;
};

/** `output` is the end of what the step printed. A `waiting` step has not run at the PR's head. */
export type CheckStep = {
  name: string;
  status: "waiting" | "running" | "passed" | "failed";
  seconds: number | null;
  output: string | null;
};

/** A plan's row; `number` is null on a gate between slices, such as a release. `prUrl` is the PR the plan names. */
export type PlanRow = { number: number | null; name: string; status: string; prUrl: string | null };

/**
 * `state` adds what Kaizen and GitHub know to the plan's `status`: `review` waits on its pull request, `active` on the
 * agent or the reviewer in Kaizen. `sliceId` is the slice Kaizen last started for the row and did not discard.
 */
export type PlanItem = PlanRow & { state: "todo" | "active" | "review" | "done"; sliceId: number | null };

/**
 * A repo's plan as its branch last held it. `next` is the number of the slice that can start now; when it is null,
 * `blocker` says why. `behind` counts the default branch's commits that `branch` lacks, null when not known.
 */
export type Plan = {
  owner: string;
  repo: string;
  branch: string;
  url: string;
  items: PlanItem[];
  next: number | null;
  blocker: string | null;
  behind: number | null;
  error: string | null;
};

/** A repo's `plan` in agents.json. */
export type PlanEntry = { branch: string; path: string; skill: string | null; tests: string[] };

/** `terminal`: the reviewer writes it with an agent. `review`: handed back. `created`: pushed and in agents.json. */
export type PlanDraftStatus = "terminal" | "review" | "created" | "discarded";

/** A plan that is written on `branch`, made from `baseRef`, and not pushed before it is created. */
export type PlanDraft = {
  id: number;
  owner: string;
  repo: string;
  baseRef: string;
  branch: string;
  goal: string;
  status: PlanDraftStatus;
  startedAt: string;
  updatedAt: string;
};

/**
 * The draft as commit `sha` holds it: the plan, its notes and its skill, in that order and as far as committed, the rows
 * of the plan's table, and the entry agents.json gets.
 * `problems` says what keeps it from being created.
 */
export type PlanDraftDetail = PlanDraft & {
  sha: string | null;
  files: { path: string; text: string }[];
  rows: PlanRow[];
  problems: string[];
  entry: PlanEntry | null;
};

/**
 * `asking`: the agent stopped with a question. `ready`: the work is committed and passed the checks. `failed`: it
 * stopped before that. `terminal`: the reviewer works with the agent in a terminal. `opened`: its pull request `prId`
 * has all its commits; the other states can have a `prId` too, once the reviewer replies after that.
 */
export type SliceStatus = "running" | "asking" | "ready" | "failed" | "terminal" | "opened" | "discarded";

/** A plan's slice that an agent works on in `branch`, made from `baseRef` at `startSha`; `summary` is Markdown. */
export type Slice = {
  id: number;
  owner: string;
  repo: string;
  number: number;
  name: string;
  baseRef: string;
  branch: string;
  status: SliceStatus;
  startSha: string | null;
  endSha: string | null;
  title: string | null;
  summary: string | null;
  error: string | null;
  prId: number | null;
  startedAt: string;
  updatedAt: string;
};

/**
 * A run event, the reviewer's reply (`user`), a check step's start or end, a `CheckStep` as JSON (`check`), or the
 * slice's move to or from a terminal (`terminal`).
 */
export type SliceEvent = Omit<RunEvent, "kind" | "at"> & { kind: RunEvent["kind"] | "user" | "check" | "terminal"; at: string };

/**
 * `testsChanged` lists the files of the plan's `tests` that existed before the slice and that it changed or deleted; `pr`
 * is the pull request the slice was opened as, null before that; `packages` lists the direct dependencies it changed.
 */
export type SliceDetail = Slice & {
  events: SliceEvent[];
  testsChanged: string[];
  packages: PackageChange[];
  pr: PullRequest | null;
  mise: MiseChange | null;
};

/** The slice's mise config, which the reviewer must approve by `digest` before mise runs on it. */
export type MiseChange = { digest: string; details: ApprovalDetails["mise-config"] };

/** The version ranges a manifest had and has for a package; null where it does not name it. */
export type PackageChange = { name: string; from: string | null; to: string | null };

/**
 * What a mirrored terminal does; `data` is base64 of terminal output. `screen` replaces all that came before it,
 * scrollback included. A `theme` color is `#rrggbb`, or null for the built-in one, and `palette` pairs an index with one.
 * `status` is what the program last reported about itself: `blocked` waits for the reviewer, for a `permission`, a
 * `question` or `auth`.
 */
export type TerminalEvent =
  | { kind: "screen" | "output"; data: string }
  | { kind: "resize"; cols: number; rows: number }
  | { kind: "theme"; foreground: string | null; background: string | null; cursor: string | null; palette: [number, string][] }
  | { kind: "status"; state: string; waitsFor: string | null; message: string | null }
  | { kind: "closed" };

/** The checks agents.json names for the PR's repo, in containers. */
export type Checks = {
  running: boolean;
  steps: CheckStep[];
  error: string | null;
  /** The request that stopped the last checks before they ran anything, null otherwise. */
  approval: Approval | null;
};
