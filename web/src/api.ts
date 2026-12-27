import type {
  AgentRun,
  AgentRunDetail,
  Approval,
  ApprovalAsked,
  Checks,
  CommentReply,
  CommitDetail,
  Dashboard,
  Discussion,
  FileDiff,
  GitHubThread,
  GroupingState,
  KaizenWaiting,
  NewReviewComment,
  PullRequest,
  PullRequestDetail,
  PullRequestPage,
  Plan,
  PlanDraft,
  PlanDraftDetail,
  Repo,
  ReviewComment,
  Slice,
  SliceDetail,
  TestCheck,
  TriageStatus,
  ViewedChange,
  Workspace,
  Worktree,
} from '@kaizen/server/types'

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...init?.headers },
  })
  if (res.status === 204) return undefined as T
  const body = await res.json()
  if (!res.ok) throw new Error(body.error ?? `Request failed with ${res.status}`)
  return body as T
}

export const api = {
  /** Asks GitHub for the signed-in user's open PRs in `workspace`, on every call. */
  getDashboard: (workspace: Workspace) => request<Dashboard>(`/dashboard?workspace=${workspace}`),
  /** The rounds of the PRs in `workspace` that wait for the reviewer, from Kaizen's own state. */
  listWaiting: (workspace: Workspace) => request<KaizenWaiting>(`/waiting?workspace=${workspace}`),
  /** `page` counts from 1; `search` takes qualifiers such as `repo:owner/name` and `is:open`. */
  listPullRequests: (archived: boolean, page: number, search: string, workspace: Workspace) =>
    request<PullRequestPage>(
      `/prs?${archived ? 'archived&' : ''}page=${page}&q=${encodeURIComponent(search)}&workspace=${workspace}`,
    ),
  setArchived: (id: number, archived: boolean) =>
    request<PullRequest>(`/prs/${id}/archived`, { method: 'PUT', body: JSON.stringify({ archived }) }),
  addPullRequest: (url: string) =>
    request<PullRequest>('/prs', { method: 'POST', body: JSON.stringify({ url }) }),
  /** Answers from the last fetch when there is one, without asking GitHub. */
  getPullRequest: (id: number) => request<PullRequestDetail>(`/prs/${id}`),
  /** Fetches the PR from GitHub and retries a failed triage. */
  refreshPullRequest: (id: number) => request<PullRequestDetail>(`/prs/${id}/refresh`, { method: 'POST' }),
  /** `commitSha` places the comment's lines on that commit of the PR instead of on its head. */
  addComment: (prId: number, comment: NewReviewComment, commitSha?: string) =>
    request<ReviewComment>(`/prs/${prId}/comments`, {
      method: 'POST',
      body: JSON.stringify({ ...comment, commitSha }),
    }),
  editComment: (id: number, body: string) =>
    request<ReviewComment>(`/comments/${id}`, { method: 'PATCH', body: JSON.stringify({ body }) }),
  deleteComment: (id: number) => request<void>(`/comments/${id}`, { method: 'DELETE' }),
  listComments: (prId: number) => request<ReviewComment[]>(`/prs/${prId}/comments`),
  /** Asks GitHub for the PR's review threads, on every call. */
  getGitHubThreads: (prId: number) => request<GitHubThread[]>(`/prs/${prId}/github-threads`),
  getTriage: (prId: number) => request<TriageStatus>(`/prs/${prId}/triage`),
  getGrouping: (prId: number) => request<GroupingState>(`/prs/${prId}/grouping`),
  startGrouping: (prId: number) => request<GroupingState>(`/prs/${prId}/grouping`, { method: 'POST' }),
  setViewed: (prId: number, change: ViewedChange, viewed: boolean) =>
    request<void>(`/prs/${prId}/viewed`, { method: 'PUT', body: JSON.stringify({ ...change, viewed }) }),
  saveRepo: (owner: string, repo: string, clonePath: string) =>
    request<Repo>(`/repos/${owner}/${repo}`, { method: 'PUT', body: JSON.stringify({ clonePath }) }),
  getWorktree: (prId: number) => request<Worktree>(`/prs/${prId}/worktree`),
  discardUncommitted: (prId: number) => request<Worktree>(`/prs/${prId}/worktree/discard`, { method: 'POST' }),
  /** Asks every approval a round would stop for and returns those the reviewer has not given. */
  roundApprovals: (prId: number) => request<ApprovalAsked[]>(`/prs/${prId}/runs/approvals`, { method: 'POST' }),
  startRun: (prId: number) => request<AgentRun>(`/prs/${prId}/runs`, { method: 'POST' }),
  listRuns: (prId: number) => request<AgentRun[]>(`/prs/${prId}/runs`),
  getRun: (id: number) => request<AgentRunDetail>(`/runs/${id}`),
  pushRun: (id: number) => request<AgentRun>(`/runs/${id}/push`, { method: 'POST' }),
  discardRun: (id: number) => request<AgentRun>(`/runs/${id}/discard`, { method: 'POST' }),
  stopRun: (id: number) => request<AgentRun>(`/runs/${id}/stop`, { method: 'POST' }),
  /** Posts `body` to the GitHub thread that comment `commentId` was made from, as its reply from run `runId`. */
  replyOnGitHub: (runId: number, commentId: number, body: string) =>
    request<CommentReply>(`/runs/${runId}/replies/${commentId}/github`, { method: 'POST', body: JSON.stringify({ body }) }),
  getRunFiles: (id: number) => request<FileDiff[]>(`/runs/${id}/files`),
  addRunComment: (runId: number, comment: NewReviewComment) =>
    request<ReviewComment>(`/runs/${runId}/comments`, {
      method: 'POST',
      body: JSON.stringify(comment),
    }),
  /** Opens `path`, at `line` when given, in the reviewer's editor, from the PR's worktree, or its clone before the first round. */
  openInEditor: (prId: number, path: string, line?: number) =>
    request<void>(`/prs/${prId}/open`, { method: 'POST', body: JSON.stringify({ path, line }) }),
  /** Starts `/code-review` on the PR's head in a new discussion; the review runs on after this returns. */
  startCodeReview: (prId: number) => request<Discussion>(`/prs/${prId}/discussions`, { method: 'POST' }),
  /** The PR's last discussion, null before its first. */
  getLatestDiscussion: (prId: number) => request<Discussion | null>(`/prs/${prId}/discussions/latest`),
  /** Records that the reviewer saw the replies of discussion `id` so far, so Needs you stops listing it. */
  markDiscussionSeen: (id: number) => request<void>(`/discussions/${id}/seen`, { method: 'POST' }),
  getDiscussion: (id: number) => request<Discussion>(`/discussions/${id}`),
  /** Sends `body` to the agent in discussion `id`; the reply runs on after this returns. */
  ask: (id: number, body: string) =>
    request<Discussion>(`/discussions/${id}/messages`, { method: 'POST', body: JSON.stringify({ body }) }),
  /** Posts `body` on GitHub on lines `startLine` to `line` of `path` in the PR's diff at the head discussion `id` reviewed. */
  commentOnGitHub: (id: number, lines: { path: string; startLine: number | null; line: number }, body: string) =>
    request<Discussion>(`/discussions/${id}/github-comments`, {
      method: 'POST',
      body: JSON.stringify({ ...lines, body }),
    }),
  /** The plans agents.json names, from the clones; `refresh` asks GitHub first, which takes seconds. */
  listPlans: (workspace: Workspace, refresh: boolean) => request<Plan[]>(`/plans?workspace=${workspace}${refresh ? '&refresh' : ''}`),
  /** The repositories with a local clone. */
  listRepos: (workspace: Workspace) => request<Repo[]>(`/repos?workspace=${workspace}`),
  /** The plans being written, not yet created or discarded. */
  listPlanDrafts: (workspace: Workspace) => request<PlanDraft[]>(`/plan-drafts?workspace=${workspace}`),
  /** Makes `branch` and opens an agent in a Rex tab to write a plan there. */
  startPlanDraft: (owner: string, repo: string, branch: string, goal: string) =>
    request<PlanDraft>('/plan-drafts', { method: 'POST', body: JSON.stringify({ owner, repo, branch, goal }) }),
  getPlanDraft: (id: number) => request<PlanDraftDetail>(`/plan-drafts/${id}`),
  /** Opens the draft's session in a Rex tab, or shows the tab it is open in. */
  continuePlanDraft: (id: number) => request<PlanDraft>(`/plan-drafts/${id}/terminal`, { method: 'POST' }),
  handBackPlanDraft: (id: number) => request<PlanDraft>(`/plan-drafts/${id}/hand-back`, { method: 'POST' }),
  /** Pushes the plan's branch at `sha`, the commit on screen, and adds the plan to agents.json. */
  createPlan: (id: number, sha: string) =>
    request<PlanDraft>(`/plan-drafts/${id}/create`, { method: 'POST', body: JSON.stringify({ sha }) }),
  /** Deletes the draft's worktree and branch, with its commits. */
  discardPlanDraft: (id: number) => request<null>(`/plan-drafts/${id}/discard`, { method: 'POST' }),
  /** Starts an agent on the plan's next slice, which `number` must be; it works on after this returns. */
  startSlice: (owner: string, repo: string, number: number) =>
    request<Slice>('/slices', { method: 'POST', body: JSON.stringify({ owner, repo, number }) }),
  /** `refresh` asks GitHub for the state of the slice's pull request first. */
  getSlice: (id: number, refresh = false) => request<SliceDetail>(`/slices/${id}${refresh ? '?refresh' : ''}`),
  getSliceFiles: (id: number) => request<FileDiff[]>(`/slices/${id}/files`),
  /** Sends `body` to the slice's agent, which works on after this returns. */
  replyToSlice: (id: number, body: string) =>
    request<Slice>(`/slices/${id}/reply`, { method: 'POST', body: JSON.stringify({ body }) }),
  /** Opens the agent's session in a Rex tab, after stopping the agent, or shows the tab it is open in. */
  continueInTerminal: (id: number) => request<Slice>(`/slices/${id}/terminal`, { method: 'POST' }),
  /** Sizes the terminal the slice is open in to the page; null gives it back to Rex. */
  sizeSliceTerminal: (id: number, size: { cols: number; rows: number } | null) =>
    request<void>(`/slices/${id}/terminal/size`, size ? { method: 'PUT', body: JSON.stringify(size) } : { method: 'DELETE' }),
  /** Types into the terminal the slice is open in; `data` holds escape sequences for keys that are not text. */
  typeInSlice: (id: number, data: string) =>
    request<void>(`/slices/${id}/terminal/input`, { method: 'POST', body: JSON.stringify({ data }) }),
  /** Closes the slice's tab; its agent reports, then the checks run. */
  handBackSlice: (id: number) => request<Slice>(`/slices/${id}/hand-back`, { method: 'POST' }),
  stopSlice: (id: number) => request<void>(`/slices/${id}/stop`, { method: 'POST' }),
  /** Approves the slice's mise config that `digest` names; the agent then gets the replies that waited for it. */
  approveSliceMise: (id: number, digest: string) =>
    request<Slice>(`/slices/${id}/mise`, { method: 'POST', body: JSON.stringify({ digest }) }),
  /** Pushes the slice's branch and opens a draft pull request on GitHub, unless the slice has one. */
  openSlicePullRequest: (id: number) => request<PullRequest>(`/slices/${id}/open`, { method: 'POST' }),
  /** Deletes the slice's worktree and branch, with its commits. */
  discardSlice: (id: number) => request<null>(`/slices/${id}/discard`, { method: 'POST' }),
  openSliceInEditor: (id: number, path: string, line?: number) =>
    request<void>(`/slices/${id}/editor`, { method: 'POST', body: JSON.stringify({ path, line }) }),
  /** `problem` says why the server cannot open terminals, null when it can. */
  getTerminalProblem: () => request<{ problem: string | null }>('/terminal'),
  /** Null when agents.json names no checks for the PR's repo. */
  getChecks: (prId: number) => request<Checks | null>(`/prs/${prId}/checks`),
  /** Starts the checks at the PR's head; they run on after this returns. */
  startChecks: (prId: number) => request<Checks>(`/prs/${prId}/checks`, { method: 'POST' }),
  stopChecks: (prId: number) => request<void>(`/prs/${prId}/checks/stop`, { method: 'POST' }),
  getTestCheck: (prId: number) => request<TestCheck>(`/prs/${prId}/test-check`),
  /** Starts undoing each hunk of the PR's diff and running the repo's tests; the check runs on after this returns. */
  startTestCheck: (prId: number) => request<TestCheck>(`/prs/${prId}/test-check`, { method: 'POST' }),
  stopTestCheck: (prId: number) => request<TestCheck>(`/prs/${prId}/test-check/stop`, { method: 'POST' }),
  /** `testCommand` null infers the command from the repo's files. */
  setTestCommand: (owner: string, repo: string, testCommand: string | null) =>
    request<Repo>(`/repos/${owner}/${repo}/test-command`, { method: 'PUT', body: JSON.stringify({ testCommand }) }),
  /** Trusts exactly the content approval `id` names on its pull request; the action that asked does not rerun by itself. */
  approve: (id: number) => request<Approval>(`/approvals/${id}/approve`, { method: 'POST' }),
  decline: (id: number) => request<Approval>(`/approvals/${id}/decline`, { method: 'POST' }),
  /** Approves head-commit approval `id` and trusts its PR's author in that repository from then on. */
  trust: (id: number) => request<Approval>(`/approvals/${id}/trust`, { method: 'POST' }),
  getCommit: (prId: number, sha: string) => request<CommitDetail>(`/prs/${prId}/commits/${sha}`),
  addCommitComment: (prId: number, sha: string, comment: NewReviewComment) =>
    request<ReviewComment>(`/prs/${prId}/commits/${sha}/comments`, {
      method: 'POST',
      body: JSON.stringify(comment),
    }),
}
